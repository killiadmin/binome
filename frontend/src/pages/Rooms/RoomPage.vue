<script setup>
import {ref, onMounted, onUnmounted, computed, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {roomService, MIN_PLAYERS, MAX_PLAYERS} from '../../services/roomService'
import {characterService} from '../../services/characterService'
import {gameService} from '../../services/gameService'
import {useReverb} from '../../sockets/useReverb'
import {BButton, BCard, BContainer, BRow, BCol, BModal, BFormInput, BAlert, BSpinner, BBadge} from 'bootstrap-vue-next'
import {resetEcho} from "../../sockets/useReverb.js";
import {copyToClipboard} from '../../services/copyToClipboard'
import LobbyChat from '../../components/chat/LobbyChat.vue'
import JoinQrCode from '../../components/room/JoinQrCode.vue'
import PlayerAvatar from '../../components/player/PlayerAvatar.vue'
import AvatarEditor from '../../components/player/AvatarEditor.vue'
import PasswordPromptModal from '../../components/player/PasswordPromptModal.vue'
import ProfileSwitchModal from '../../components/player/ProfileSwitchModal.vue'
import UniverseSheet from '../../components/universe/UniverseSheet.vue'
import UniverseGallery from '../../components/universe/UniverseGallery.vue'
import {profileService} from '../../services/profileService'
import {isLoggedIn, profilePlayer, profileSwitch, setProfile, updateProfilePlayer} from '../../services/profile'
import {resumeFromProfile} from '../../services/gameSession'

const route = useRoute()
const router = useRouter()

// ─── STATE ────────────────────────────────────────────────────────────────────

const playerName = ref('')
const showCreateModal = ref(false)
const showJoinModal = ref(false)
const codeToJoin = ref('')
const error = ref(null)

// ─── PROFIL ───────────────────────────────────────────────────────────────────
// Connecté : le pseudo est celui du profil, non modifiable. Créer ou rejoindre
// un salon connecte automatiquement au profil du pseudo saisi ; on propose
// alors une seule fois de le protéger par un mot de passe.
watch(profilePlayer, (p) => { if (p) playerName.value = p.pseudo }, {immediate: true})
const showPasswordPrompt = ref(false)
// Pseudo protégé saisi sans être connecté : lien vers la connexion
const protectedPseudo = ref(null)

function afterRoomEntry(data) {
  if (!data.profile_token || !data.profile) return
  setProfile(data.profile_token, data.profile)
  const p = data.profile
  if (!p.has_password && !p.password_prompted && !p.is_admin) showPasswordPrompt.value = true
}

function roomEntryError(e, fallback) {
  const status = e.response?.status
  const message = e.response?.data?.message
  protectedPseudo.value = status === 403 && /protégé/.test(message ?? '') ? playerName.value.trim() : null
  return message || fallback
}

const roomId = ref(null)
const gameCode = ref(null)
const gameId = ref(null)
const playerId = ref(null)
const players = ref([])
const gameStatus = ref('waiting')
const isHost = ref(false)
const hostId = ref(null)
const startingGame = ref(false)
const gameStarting = ref(false)
const showRejoinModal = ref(false)
// Code affiché dans la fenêtre « Partie en cours » : distinct de gameCode, qui
// afficherait derrière elle un salon jamais chargé (QA-17)
const pendingGameCode = ref(null)
// Envois en cours : un double clic n'envoie qu'une requête (QA-11)
const entering = ref(false)
const readyPending = ref(false)
const pendingGameId   = ref(null)

// Places du salon (de MIN_PLAYERS à MAX_PLAYERS). Pas de spectateurs : une fois la
// partie lancée, le serveur refuse toute nouvelle arrivée par le code.
const maxPlayers = ref(MAX_PLAYERS)
const isFull = computed(() => players.value.length >= maxPlayers.value)
const missingPlayers = computed(() => Math.max(0, MIN_PLAYERS - players.value.length))
// Salon verrouillé par l'hôte : plus personne ne peut le rejoindre
const isLocked = ref(false)
const showQr = ref(false)

// Photo de profil : le joueur touche son propre jeton pour l'ouvrir
const showAvatarEditor = ref(false)
const me = computed(() => players.value.find(p => p.id === playerId.value) ?? null)

function setAvatar(id, url) {
  players.value = players.value.map(p => p.id === id ? {...p, avatar_url: url} : p)
}

// ─── MODE DE JEU ──────────────────────────────────────────────────────────────
const gameMode = ref('random')          // 'random' | 'cosmos'
const cosmosId = ref(null)
const cosmosOptions = ref([])            // cosmos activés par l'admin : [{ id, name, playable_universe_count, description, image }]
// Modes proposés par l'administrateur (GET /cosmos → game_modes)
const enabledModes = ref(['random', 'cosmos'])
// Options pour les joueurs éliminés (actives par défaut côté serveur)
const revealToEliminated = ref(true)     // vue omnisciente
const bestQuestionVote = ref(true)       // vote « meilleure question du round »
// Pendant la partie : univers possibles montrés à tous (active par défaut)
const showGameUniverses = ref(true)
const savingSettings = ref(false)

// Un joueur surnuméraire forme quand même une « équipe » : il consomme son
// propre univers, d'où le ceil().
const pairsNeeded = computed(() => Math.max(1, Math.ceil(players.value.length / 2)))

// Nombre impair : le dernier joueur tiré au sort jouera sans binôme.
const willHaveOrphan = computed(
    () => players.value.length >= MIN_PLAYERS && players.value.length % 2 !== 0
)

const selectedCosmos = computed(
    () => cosmosOptions.value.find(c => c.id === cosmosId.value) || null
)

const selectedCosmosFeasible = computed(
    () => !!selectedCosmos.value && selectedCosmos.value.playable_universe_count >= pairsNeeded.value
)

// ─── HÔTE ABSENT : DÉLÉGUÉ (QA-09) ─────────────────────────────────────────────
// Hôte hors ligne depuis HOST_GRACE_SECONDS : le premier membre connecté (ordre
// d'arrivée = ordre de la liste) règle la partie, verrouille, retire les absents
// et lance à sa place. Même règle que le serveur (rooms::assert_leader).
const HOST_GRACE_SECONDS = 30
const now = ref(Date.now())
let clock = null

// Secondes depuis le départ d'un membre (0 s'il est là ou si on ne sait pas)
function awaySeconds(player) {
  if (player?.online !== false || !player.offlineAt) return 0
  return Math.max(0, Math.floor((now.value - player.offlineAt) / 1000))
}

const delegateId = computed(() => {
  if (gameStatus.value !== 'waiting' || hostId.value === null) return null
  const host = players.value.find(p => p.id === hostId.value)
  if (host && awaySeconds(host) < HOST_GRACE_SECONDS) return null
  return players.value.find(p => p.id !== hostId.value && p.online !== false)?.id ?? null
})
const isDelegate = computed(() => delegateId.value !== null && delegateId.value === playerId.value)
// Moi : je mène le salon (hôte, ou délégué de l'hôte absent)
const canLead = computed(() => isHost.value || isDelegate.value)
const hostPseudo = computed(() => players.value.find(p => p.id === hostId.value)?.pseudo ?? "l'hôte")
const delegatePseudo = computed(() => players.value.find(p => p.id === delegateId.value)?.pseudo ?? null)

// L'hôte retire qui il veut ; le délégué, seulement un absent depuis 30 s (l'hôte compris)
function canKick(player) {
  if (player.id === playerId.value) return false
  if (isHost.value) return true
  return isDelegate.value && awaySeconds(player) >= HOST_GRACE_SECONDS
}

const startBlockedReason = computed(() => {
  if (missingPlayers.value > 0) {
    const n = missingPlayers.value
    return `Il faut au moins ${MIN_PLAYERS} joueurs pour démarrer (encore ${n} joueur${n > 1 ? 's' : ''}).`
  }
  // Un absent au lancement bloquerait le vote des personnages (QA-02)
  const away = players.value.find(p => p.online === false)
  if (away) return `${away.pseudo} est hors ligne : attends son retour, ou retire-le du salon.`
  if (gameMode.value !== 'cosmos') return null
  if (!cosmosId.value) return 'Choisis un cosmos pour démarrer.'
  if (!selectedCosmosFeasible.value) {
    const n = selectedCosmos.value?.playable_universe_count ?? 0
    return `${selectedCosmos.value?.name} : ${n} binôme(s) possible(s), il en faut ${pairsNeeded.value}.`
  }
  return null
})

// Fiches des univers (modale « Voir les fiches ») : vignettes, puis la fiche
// touchée ; l'hôte peut choisir le cosmos depuis sa fiche.
const showUniverses = ref(false)
const universeDetail = ref(null)

function openUniverses() {
  universeDetail.value = null
  showUniverses.value = true
}

function cosmosFeasible(c) {
  return !!c && c.playable_universe_count >= pairsNeeded.value
}

function chooseCosmos(c) {
  if (!canLead.value || !cosmosFeasible(c)) return
  cosmosId.value = c.id
  showUniverses.value = false
  handleUpdateSettings()
}

async function loadCosmosOptions() {
  try {
    const res = await characterService.listCosmos()
    cosmosOptions.value = (res.data.cosmos ?? []).filter(c => c.is_enabled !== false)
    if (res.data.game_modes?.length) enabledModes.value = res.data.game_modes
  } catch {
    cosmosOptions.value = []
  }
}

// Mode du salon désactivé depuis par l'admin (ou salon créé avant) : on affiche
// le premier mode proposé ; le serveur l'enregistre au choix du cosmos.
watch([gameMode, enabledModes], () => {
  if (!enabledModes.value.includes(gameMode.value)) gameMode.value = enabledModes.value[0]
})

async function handleUpdateSettings() {
  if (!canLead.value || !roomId.value) return
  // En mode cosmos, on n'enregistre qu'une fois le cosmos choisi (évite un 422 inutile).
  if (gameMode.value === 'cosmos' && !cosmosId.value) return
  savingSettings.value = true
  error.value = null

  try {
    await roomService.updateSettings(roomId.value, playerId.value, {
      gameMode: gameMode.value,
      cosmosId: gameMode.value === 'cosmos' ? cosmosId.value : null,
      revealToEliminated: revealToEliminated.value,
      bestQuestionVote: bestQuestionVote.value,
      showUniverses: showGameUniverses.value,
    })
  } catch (e) {
    error.value = e.response?.data?.message || 'Erreur lors de la mise à jour du mode de jeu.'
  } finally {
    savingSettings.value = false
  }
}

// ─── SESSION localStorage ─────────────────────────────────────────────────────

function saveSession() {
  localStorage.setItem('session', JSON.stringify({
    roomId: roomId.value,
    gameCode: gameCode.value,
    playerId: playerId.value,
    hostId: hostId.value,
    isHost: isHost.value,
    gameId: gameId.value,
  }))
}

function clearSession() {
  localStorage.removeItem('session')
}

// Page quittée : un chargement encore en attente (restoreSession) ne doit plus
// s'abonner au salon, sinon l'abonnement survit à la page.
let disposed = false

// Autre profil ouvert dans un autre onglet de ce navigateur (audit QA-20) : la
// page ne peut plus agir pour ce membre. On ferme sa connexion temps réel (il
// passe hors ligne dans le salon) et on l'explique.
const switchedAway = ref(false)
const switchedPlayer = ref(null)
watch(profileSwitch, (sw) => {
  if (!sw || disposed || !roomId.value || sw.from.id !== playerId.value) return
  resetEcho()
  switchedPlayer.value = sw.from
  switchedAway.value = true
})

// Partie lancée : session mémorisée (reprise après rechargement), puis la partie.
function enterGame(id) {
  gameStatus.value = 'in_progress'
  gameId.value = id
  saveSession()
  router.push({ name: 'RoundPage', params: { gameId: id } })
}

// Abonnement au salon (re)confirmé : les events manqués pendant une coupure
// ne sont pas rejoués. On relit le salon ; une partie lancée entre-temps y
// emmène (sinon le joueur resterait ici pendant que la partie l'attend).
async function refreshRoom(id) {
  let room
  try {
    room = (await roomService.get(id)).data.room
  } catch {
    return // réseau encore instable : le prochain abonnement réessaiera
  }
  if (disposed || roomId.value !== id) return
  if (!room.players.some(p => p.id === playerId.value)) {
    resetLocalRoom()
    error.value = 'Tu ne fais plus partie de ce salon.'
    return
  }
  if (room.current_game_id) {
    enterGame(room.current_game_id)
    return
  }
  keepOnline(room.players)
  hostId.value = room.created_by
  isHost.value = room.created_by === playerId.value
  gameMode.value = room.game_mode ?? 'random'
  cosmosId.value = room.cosmos_id ?? null
  revealToEliminated.value = room.reveal_to_eliminated ?? true
  bestQuestionVote.value = room.best_question_vote ?? true
  showGameUniverses.value = room.show_universes ?? true
  maxPlayers.value = room.max_players ?? MAX_PLAYERS
  isLocked.value = !!room.is_locked
}

// Reprise à refaire : le serveur était injoignable. Au retour d'une autre
// application, le réseau du téléphone revient souvent après l'ouverture de la page.
let restorePending = false
let restoring = null // vérification en cours, partagée par ses appelants
let retryTimer = null
let retriesLeft = 0
const RESTORE_RETRIES = 3
const RESTORE_RETRY_MS = 1500
const RESTORE_TIMEOUT_MS = 5000

// Une requête figée par la mise en veille peut ne jamais répondre. Minuteur JS
// plutôt que l'option `timeout` d'axios : WebKit (iPhone) ne la déclenche pas toujours.
function withTimeout() {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), RESTORE_TIMEOUT_MS)
  return {signal: controller.signal}
}

// Parties quittées depuis cette page (« Abandonner ») : plus proposées
const leftGames = new Set()

function hasLeftGame({current, games}) {
  const id = current?.game_id
  return !!id && (leftGames.has(id) || !!games?.some(g => g.game_id === id && g.is_excluded))
}

// Aucune réponse exploitable : on ne sait rien du salon ni de la partie
function isUnreachable(e) {
  const status = e.response?.status
  return !!e.isAxiosError && (!status || status >= 500 || status === 429)
}

/**
 * Cherche un salon ou une partie à reprendre, et relance quelques fois si le
 * serveur est injoignable. Renvoie true si la page a repris la main (salon,
 * fenêtre « Partie en cours », connexion), false s'il n'y a rien à reprendre.
 */
function tryRestore() {
  clearTimeout(retryTimer)
  restoring ??= restoreSession().finally(() => {
    restoring = null
    if (restorePending && !disposed && retriesLeft > 0) {
      retriesLeft--
      retryTimer = setTimeout(tryRestore, RESTORE_RETRY_MS)
    }
  })
  return restoring
}

// Page de nouveau visible ou réseau revenu : on reprend une vérification restée en suspens
function handleWakeUp() {
  if (!restorePending || document.visibilityState === 'hidden') return
  retriesLeft = RESTORE_RETRIES
  tryRestore()
}

async function restoreSession() {
  restorePending = false
  // Page quittée, ou joueur entré entre-temps dans un salon : rien à reprendre
  const settled = () => disposed || entering.value || !!roomId.value
  if (settled() || showRejoinModal.value) return true

  try {
    let raw = localStorage.getItem('session')
    if (!raw && isLoggedIn.value) {
      // Session locale perdue ou autre navigateur : on retrouve le salon / la
      // partie du profil connecté
      const {data} = await profileService.show(withTimeout())
      if (settled()) return true
      updateProfilePlayer(data.player)
      if (hasLeftGame(data)) return false
      if (resumeFromProfile(data.player.id, data.current)) raw = localStorage.getItem('session')
    }
    if (!raw) return false

    const session = JSON.parse(raw)

    // Session de jeu sans le jeton de CE joueur (session antérieure aux jetons,
    // profil déconnecté…) : le serveur refuserait toute action et tout canal
    // temps réel. La connexion ramène au salon / à la partie en cours.
    if (!isLoggedIn.value || profilePlayer.value?.id !== session.playerId) {
      clearSession()
      router.replace({name: 'Login', query: {expired: '1'}})
      return true
    }

    if (session.gameId) {
      // La session n'est nettoyée que via le bouton du tableau des scores : si
      // le joueur a quitté autrement (navbar, retour, onglet fermé), le gameId
      // d'une partie terminée traîne encore. On vérifie avant de proposer.
      const game = await gameService.show(session.gameId, withTimeout())
      if (settled()) return true
      if (game.status === 'finished') {
        clearSession()
        return false
      }

      pendingGameId.value = session.gameId
      playerId.value  = session.playerId
      pendingGameCode.value = session.gameCode
      error.value = null
      showCreateModal.value = false
      showJoinModal.value = false
      showRejoinModal.value = true
      return true
    }

    const res = await roomService.get(session.roomId, withTimeout())
    if (settled()) return true

    // Exclu (ou retiré) pendant l'absence : la session ne vaut plus rien
    if (!res.data.room.players.some(p => p.id === session.playerId)) {
      clearSession()
      error.value = 'Tu ne fais plus partie de ce salon.'
      return false
    }

    showCreateModal.value = false
    showJoinModal.value = false
    roomId.value   = session.roomId
    gameCode.value = session.gameCode
    playerId.value = session.playerId
    hostId.value   = session.hostId
    isHost.value   = session.isHost
    players.value  = res.data.room.players
    gameMode.value = res.data.room.game_mode ?? 'random'
    cosmosId.value = res.data.room.cosmos_id ?? null
    revealToEliminated.value = res.data.room.reveal_to_eliminated ?? true
    bestQuestionVote.value = res.data.room.best_question_vote ?? true
    showGameUniverses.value = res.data.room.show_universes ?? true
    maxPlayers.value = res.data.room.max_players ?? MAX_PLAYERS
    isLocked.value = !!res.data.room.is_locked

    // Partie lancée pendant l'absence (réseau coupé au lancement) : on y va
    if (res.data.room.current_game_id) {
      enterGame(res.data.room.current_game_id)
      return true
    }

    resetEcho()
    initLobby(session.roomId)
    return true

  } catch (e) {
    if (settled()) return true
    // Serveur injoignable : la session est gardée, la partie continue peut-être
    if (isUnreachable(e)) {
      restorePending = true
      return false
    }
    // Salon ou partie supprimés, session illisible
    clearSession()
    return e.response?.status === 401 // api.js renvoie alors vers la connexion
  }
}

function handleRejoinGame() {
  showRejoinModal.value = false
  router.push({ name: 'RoundPage', params: { gameId: pendingGameId.value } })
}

// Lien de partage / QR code : /rooms?code=XXXXXX ouvre directement la modale
// « Rejoindre » avec le code rempli. Ignoré si on est déjà dans un salon.
function prefillJoinFromLink() {
  const code = String(route.query.code ?? '').trim().toUpperCase()
  if (!code) return
  router.replace({ query: {} })
  if (gameCode.value || showRejoinModal.value) return
  codeToJoin.value = code
  // Connecté : le pseudo est connu, le code aussi → on entre directement
  if (isLoggedIn.value) handleJoinGame()
  else showJoinModal.value = true
}

// Avant de créer ou de rejoindre : le joueur a-t-il déjà une partie (ou un salon)
// en cours ? Même vérification qu'au chargement de la page, sans la recharger.
// Sans réponse du serveur on s'arrête là : un second salon ferait perdre la partie.
const checking = ref(false)

async function resumedInstead() {
  checking.value = true
  try {
    const alreadyRunning = !!restoring
    let resumed = await tryRestore()
    // Vérification lancée avant l'appui (figée par la veille ?) : on en refait une
    if (alreadyRunning && restorePending) resumed = await tryRestore()
    if (restorePending) {
      error.value = 'Serveur injoignable. Vérifie ta connexion, puis réessaie.'
      return true
    }
    return resumed
  } finally {
    checking.value = false
  }
}

// Connecté, le pseudo est le seul champ : pas de modale, création immédiate.
async function openCreate() {
  if (checking.value) return
  error.value = null
  protectedPseudo.value = null
  if (await resumedInstead()) return
  if (isLoggedIn.value) handleCreateGame()
  else showCreateModal.value = true
}

async function openJoin() {
  if (checking.value) return
  error.value = null
  protectedPseudo.value = null
  if (await resumedInstead()) return
  showJoinModal.value = true
}

// « Abandonner » : le joueur quitte réellement la partie (exclusion volontaire,
// QA-08), après confirmation ; la partie ne l'attend plus.
const confirmingAbandon = ref(false)
const abandoning = ref(false)
const abandonError = ref(null)

async function handleAbandonGame() {
  if (abandoning.value) return
  abandoning.value = true
  abandonError.value = null
  try {
    await gameService.excludePlayer(pendingGameId.value, playerId.value, playerId.value)
  } catch (e) {
    // 409 / 404 : partie finie ou supprimée, ou déjà éliminé : elle ne l'attend plus
    if (![404, 409].includes(e.response?.status)) {
      abandonError.value = e.response?.data?.message || "Impossible de quitter la partie. Réessaie."
      abandoning.value = false
      return
    }
  }
  abandoning.value = false
  confirmingAbandon.value = false
  leftGames.add(pendingGameId.value)
  clearSession()
  showRejoinModal.value = false
  pendingGameId.value   = null
  pendingGameCode.value = null
  playerId.value        = null
  gameCode.value        = null
}

// ─── WEBSOCKET LOBBY ──────────────────────────────────────────────────────────

function initLobby(id) {
  const {joinRoom} = useReverb(playerId.value)

  joinRoom(id, {
    onHere: (members) => {
      refreshRoom(id)
      const stamp = Date.now()
      players.value = players.value.map(p => {
        const online = members.some(m => m.id === p.id)
        return {...p, online, offlineAt: online ? null : (p.offlineAt ?? stamp)}
      })
      members.forEach(member => {
        const exists = players.value.find(p => p.id === member.id)
        if (!exists) {
          players.value.push({
            id: member.id,
            pseudo: member.pseudo,
            is_ready: false,
            online: true,
          })
        }
      })
    },
    onJoining: (member) => {
      const player = players.value.find(p => p.id === member.id)
      if (player) {
        if (player._offlineTimeout) {
          clearTimeout(player._offlineTimeout)
          player._offlineTimeout = null
        }
        player.online = true
        player.offlineAt = null
      } else {
        players.value.push({
          id: member.id,
          pseudo: member.pseudo,
          is_ready: false,
          online: true,
        })
      }
    },
    onLeaving: (member) => {
      const player = players.value.find(p => p.id === member.id)
      if (player) {
        // Relu par id : la liste a pu être remplacée entre-temps (« prêt »…)
        player._offlineTimeout = setTimeout(() => {
          const current = players.value.find(p => p.id === member.id)
          if (current) {
            current.online = false
            current.offlineAt = Date.now() - 2000
          }
        }, 2000)
      }
    },
    // Les listes du serveur n'ont pas la présence : celle de chacun est gardée
    onPlayerJoined: (data) => {
      keepOnline(data.players)
    },
    onPlayerReady: (data) => {
      keepOnline(data.players)
    },
    onPlayerAvatarUpdated: (data) => setAvatar(data.player_id, data.avatar_url),
    onRoomSettingsUpdated: (data) => {
      gameMode.value = data.game_mode ?? 'random'
      cosmosId.value = data.cosmos_id ?? null
      revealToEliminated.value = data.reveal_to_eliminated ?? true
      bestQuestionVote.value = data.best_question_vote ?? true
      showGameUniverses.value = data.show_universes ?? true
    },
    onGameStarted: (data) => enterGame(data.game_id),
    onError: () => {
      error.value = 'Connexion WebSocket perdue. Recharge la page.'
    },
    onPlayerKicked: (data) => {
      if (data.player.id === playerId.value) {
        resetLocalRoom()
        error.value = `${data.kicked_by.pseudo} t'a exclu du salon.`
        return
      }
      keepOnline(data.players)
      if (kickTarget.value?.id === data.player.id) kickTarget.value = null
      // Le délégué a retiré l'hôte absent : le titre lui revient
      if (data.new_host_id) {
        hostId.value = data.new_host_id
        isHost.value = data.new_host_id === playerId.value
        saveSession()
      }
    },
    onRoomLockUpdated: (data) => {
      isLocked.value = !!data.is_locked
    },
    onPlayerLeft: (data) => {
      // Retiré par un administrateur (onglet Joueurs) : on quitte le lobby.
      if (!data.players.some(p => p.id === playerId.value)) {
        resetLocalRoom()
        error.value = 'Tu as été retiré du salon par un administrateur.'
        return
      }

      keepOnline(data.players)

      if (data.new_host_id) {
        hostId.value = data.new_host_id
        if (data.new_host_id === playerId.value) {
          isHost.value = true
        }
      }
    },
  })
}

// ─── ACTIONS ──────────────────────────────────────────────────────────────────

const handleCreateGame = async () => {
  if (entering.value) return
  if (!playerName.value.trim()) {
    error.value = 'Entre un pseudo pour continuer.'
    return
  }
  error.value = null
  entering.value = true

  try {
    const res = await roomService.create(playerName.value)

    roomId.value = res.data.room.id
    gameCode.value = res.data.room.code
    playerId.value = res.data.player.id
    hostId.value = res.data.player.id
    isHost.value = true
    maxPlayers.value = res.data.room.max_players ?? MAX_PLAYERS
    gameMode.value = enabledModes.value.includes('random') ? 'random' : enabledModes.value[0]
    cosmosId.value = null
    revealToEliminated.value = true
    bestQuestionVote.value = true
    showGameUniverses.value = true
    isLocked.value = false
    players.value = [{
      id: res.data.player.id,
      pseudo: res.data.player.pseudo,
      is_ready: false,
      avatar_url: res.data.player.avatar_url ?? null,
    }]

    // Jeton du profil AVANT d'ouvrir le WebSocket : le serveur en déduit le joueur
    afterRoomEntry(res.data)
    saveSession()
    resetEcho()
    initLobby(roomId.value)

    showCreateModal.value = false
  } catch (e) {
    error.value = roomEntryError(e, 'Erreur lors de la création du salon.')
  } finally {
    entering.value = false
  }
}

const handleJoinGame = async () => {
  if (entering.value) return
  if (!playerName.value.trim() || !codeToJoin.value.trim()) {
    error.value = playerName.value.trim() ? 'Entre le code du salon.' : 'Entre un pseudo pour continuer.'
    return
  }
  error.value = null
  entering.value = true

  try {
    const res = await roomService.join(codeToJoin.value, playerName.value)

    roomId.value = res.data.room.id
    gameCode.value = res.data.room.code
    playerId.value = res.data.player.id
    players.value = res.data.room.players
    gameMode.value = res.data.room.game_mode ?? 'random'
    cosmosId.value = res.data.room.cosmos_id ?? null
    revealToEliminated.value = res.data.room.reveal_to_eliminated ?? true
    bestQuestionVote.value = res.data.room.best_question_vote ?? true
    showGameUniverses.value = res.data.room.show_universes ?? true
    maxPlayers.value = res.data.room.max_players ?? MAX_PLAYERS
    // Un membre qui revient (hôte compris) peut trouver son salon verrouillé :
    // verrou et hôte sont relus au premier abonnement (refreshRoom)
    isLocked.value = false
    isHost.value = false

    // Jeton du profil AVANT d'ouvrir le WebSocket : le serveur en déduit le joueur
    afterRoomEntry(res.data)
    showJoinModal.value = false
    // Membre qui revient pendant la partie de son salon : il y retourne
    if (res.data.room.current_game_id) {
      enterGame(res.data.room.current_game_id)
      return
    }
    saveSession()
    resetEcho()
    initLobby(roomId.value)
  } catch (e) {
    error.value = roomEntryError(e, 'Erreur lors de la connexion au salon.')
  } finally {
    entering.value = false
  }
}

const handleReady = async () => {
  if (!roomId.value || !playerId.value || readyPending.value) return
  error.value = null
  readyPending.value = true

  try {
    // L'état voulu, pas une bascule : un envoi répété ne défait pas le premier
    const {data} = await roomService.ready(roomId.value, playerId.value, !isCurrentPlayerReady.value)
    keepOnline(data.players)
  } catch (e) {
    error.value = e.response?.data?.message || 'Erreur.'
  } finally {
    readyPending.value = false
  }
}

const handleStartGame = async () => {
  error.value = null
  startingGame.value = true

  try {
    const res = await roomService.start(roomId.value, playerId.value)
    gameId.value = res.data.game_id
    saveSession()

    await router.push({
      name: 'RoundPage',
      params: {gameId: res.data.game_id}
    })

  } catch (e) {
    error.value = e.response?.data?.message || 'Erreur lors du démarrage.'
    startingGame.value = false
  }
}

const showLeaveModal = ref(false)

// ─── HÔTE : verrou et exclusion ────────────────────────────────────────────────
const togglingLock = ref(false)

async function setLocked(locked) {
  if (!canLead.value || togglingLock.value) return
  togglingLock.value = true
  error.value = null
  try {
    const res = await roomService.setLocked(roomId.value, playerId.value, locked)
    isLocked.value = !!res.data.is_locked
  } catch (e) {
    error.value = e.response?.data?.message || 'Impossible de changer le verrou du salon.'
  } finally {
    togglingLock.value = false
  }
}

// Joueur à exclure (modale de confirmation)
const kickTarget = ref(null)
const kicking = ref(false)
const showKickModal = computed({
  get: () => !!kickTarget.value,
  set: (v) => { if (!v) kickTarget.value = null },
})

// La liste renvoyée par le serveur n'a pas la présence : on la garde
function keepOnline(list) {
  players.value = list.map(p => {
    const known = players.value.find(o => o.id === p.id)
    return {...p, online: known?.online, offlineAt: known?.offlineAt ?? null}
  })
}

async function handleKick(alsoLock = false) {
  const target = kickTarget.value
  if (!target || kicking.value) return
  kicking.value = true
  error.value = null
  try {
    const res = await roomService.kick(roomId.value, playerId.value, target.id)
    keepOnline(res.data.players)
    kickTarget.value = null
    if (alsoLock && !isLocked.value) await setLocked(true)
  } catch (e) {
    kickTarget.value = null
    error.value = e.response?.data?.message || "Impossible d'exclure ce joueur."
  } finally {
    kicking.value = false
  }
}

// ─── Copie du code de la partie (clic sur l'écran LCD pour le partager) ────────
const codeCopied = ref(false)
let codeCopiedTimer = null

const copyGameCode = async () => {
  if (!gameCode.value) return
  const ok = await copyToClipboard(gameCode.value)
  if (!ok) return
  codeCopied.value = true
  clearTimeout(codeCopiedTimer)
  codeCopiedTimer = setTimeout(() => { codeCopied.value = false }, 2000)
}

const handleLeaveRoom = async () => {
  try {
    await roomService.leave(roomId.value, playerId.value)
  } catch (e) {
    // 409 : le joueur est dans la partie en cours, il reste dans le salon
    if (e.response?.status === 409) {
      error.value = e.response.data?.message || 'Impossible de quitter le salon pendant la partie.'
      showLeaveModal.value = false
      return
    }
    console.error('Erreur leave:', e)
  }

  resetLocalRoom()
}

// Retour à l'écran d'accueil du hall : départ volontaire ou retrait par un admin.
function resetLocalRoom() {
  const {leaveRoom} = useReverb(playerId.value)
  leaveRoom(roomId.value)
  resetEcho()
  clearSession()
  roomId.value = null
  gameCode.value = null
  playerId.value = null
  maxPlayers.value = MAX_PLAYERS
  isLocked.value = false
  kickTarget.value = null
  showQr.value = false
  players.value = []
  isHost.value = false
  hostId.value = null
  showLeaveModal.value = false
}

const isCurrentPlayerReady = computed(() => {
  const me = players.value.find(p => p.id === playerId.value)
  return me?.is_ready ?? false
})

// ─── LIFECYCLE ────────────────────────────────────────────────────────────────

onMounted(async () => {
  clock = setInterval(() => { now.value = Date.now() }, 1000)
  if (route.query.kicked) {
    error.value = "L'hôte t'a exclu du salon."
    router.replace({query: {}})
  }
  loadCosmosOptions()
  document.addEventListener('visibilitychange', handleWakeUp)
  window.addEventListener('online', handleWakeUp)
  retriesLeft = RESTORE_RETRIES
  await tryRestore()
  if (disposed) return
  prefillJoinFromLink()
})

onUnmounted(() => {
  disposed = true
  clearInterval(clock)
  clearTimeout(retryTimer)
  document.removeEventListener('visibilitychange', handleWakeUp)
  window.removeEventListener('online', handleWakeUp)
  if (roomId.value) {
    const {leaveRoom} = useReverb(playerId.value)
    leaveRoom(roomId.value)
  }
})

// ─── UI HELPERS ───────────────────────────────────────────────────────────────
const getGameStatusText = (s) => s === 'in_progress' ? 'En cours' : 'En attente'
const getGameStatusClass = (s) => s === 'in_progress' ? 'text-danger' : 'text-success'
</script>

<template>
  <div class="arcade-page arcade-bg">
    <BContainer>
      <div class="arcade-title-wrap">
        <h1 class="arcade-title">Salons de jeu</h1>
        <p class="arcade-subtitle">Rassemble ton binôme et lance la partie !</p>
      </div>

      <!-- Même colonne que la carte du salon : le bandeau ne déborde pas du contenu -->
      <BRow v-if="error && !showCreateModal && !showJoinModal" class="justify-content-center">
        <BCol cols="12" md="7" lg="6" :style="{ minWidth: 'min(360px, 100%)' }">
          <div class="arcade-alert page-alert" role="alert">
            <i class="fa-solid fa-triangle-exclamation"></i> {{ error }}
            <router-link v-if="protectedPseudo" :to="{ name: 'Login', query: { pseudo: protectedPseudo } }" class="login-link">
              Se connecter
            </router-link>
          </div>
        </BCol>
      </BRow>

      <!-- Boutons principaux : masqués quand un salon est actif, pour libérer l'écran -->
      <div v-if="!gameCode" class="cabinet-buttons">
        <button class="cabinet-btn stacked" type="button" :disabled="entering || checking" @click="openCreate">
          <span class="cabinet-btn__icon"><i class="fa-solid fa-plus"></i></span>
          <span class="cabinet-btn__label">Créer une partie</span>
        </button>
        <button class="cabinet-btn stacked" type="button" :disabled="entering || checking" @click="openJoin">
          <span class="cabinet-btn__icon"><i class="fa-solid fa-right-to-bracket"></i></span>
          <span class="cabinet-btn__label">Rejoindre une partie</span>
        </button>
      </div>

      <!-- Carte du salon actif -->
      <BRow v-if="gameCode" class="justify-content-center" :style="{ paddingBottom: '100px' }">
        <BCol cols="12" md="7" lg="6" :style="{ minWidth: 'min(360px, 100%)' }">
          <div class="board-card">
            <div class="board-card__rivet board-card__rivet--tl"></div>
            <div class="board-card__rivet board-card__rivet--tr"></div>
            <div class="board-card__rivet board-card__rivet--bl"></div>
            <div class="board-card__rivet board-card__rivet--br"></div>

            <h2 class="board-card__title">Votre partie</h2>

            <div class="lcd-screen">
              <span class="lcd-label">Code</span>
              <button
                  type="button"
                  class="lcd-code lcd-code--copy"
                  :class="{ 'is-copied': codeCopied }"
                  :title="codeCopied ? 'Code copié !' : 'Cliquer pour copier le code et le partager'"
                  @click="copyGameCode"
              >
                <span v-for="(char, i) in gameCode.split('')" :key="i" class="lcd-char">{{ char }}</span>
              </button>
              <span class="lcd-copy-hint">
                <i class="fa-solid" :class="codeCopied ? 'fa-check' : 'fa-copy'"></i>
                {{ codeCopied ? 'Copié !' : 'Toucher pour copier' }}
              </span>
            </div>

            <div class="qr-toggle-wrap">
              <button type="button" class="qr-toggle" :aria-expanded="showQr" @click="showQr = !showQr">
                <i class="fa-solid fa-qrcode"></i>
                {{ showQr ? 'Masquer le QR code' : 'QR code pour rejoindre' }}
              </button>
              <button
                  v-if="canLead"
                  type="button"
                  class="qr-toggle lock-toggle"
                  :class="{ 'is-locked': isLocked }"
                  :aria-pressed="isLocked"
                  :disabled="togglingLock"
                  :title="isLocked ? 'Rouvrir le salon aux nouveaux joueurs' : 'Empêcher de nouveaux joueurs d\'entrer'"
                  @click="setLocked(!isLocked)"
              >
                <i class="fa-solid" :class="isLocked ? 'fa-lock' : 'fa-lock-open'"></i>
                {{ isLocked ? 'Salon verrouillé' : 'Verrouiller' }}
              </button>
            </div>
            <JoinQrCode v-if="showQr" :code="gameCode" />

            <div class="status-pills">
              <span class="pill">
                <i class="fa-solid fa-users"></i> {{ players.length }} / {{ maxPlayers }} joueurs
              </span>
              <span v-if="isFull && gameStatus === 'waiting'" class="pill pill--locked">
                <i class="fa-solid fa-user-lock"></i> Complet
              </span>
              <span class="pill" :class="gameStatus === 'in_progress' ? 'pill--danger' : 'pill--success'">
                <span class="pill-dot"></span>
                {{ getGameStatusText(gameStatus) }}
              </span>
              <span v-if="isLocked" class="pill pill--locked">
                <i class="fa-solid fa-lock"></i> Verrouillé
              </span>
              <span v-if="willHaveOrphan && gameStatus === 'waiting'" class="pill pill--orphan">
                <i class="fa-solid fa-user-slash"></i> 1 orphelin
              </span>
            </div>

            <p v-if="gameStatus === 'waiting'" class="limits-hint">
              <i class="fa-solid fa-circle-info"></i>
              De {{ MIN_PLAYERS }} à {{ maxPlayers }} joueurs. Seuls les joueurs présents au lancement jouent :
              une fois la partie commencée, personne ne peut plus entrer avec le code.
            </p>

            <p v-if="willHaveOrphan && gameStatus === 'waiting'" class="orphan-hint">
              <i class="fa-solid fa-circle-info"></i>
              Nombre impair : un joueur sera tiré au sort pour jouer sans binôme.
              Il gagne les mêmes points qu'un binôme s'il finit dernier en jeu —
              mais il ne saura pas qu'il est seul.
            </p>

            <!-- Liste des joueurs -->
            <div class="roster">
              <h5 class="roster__title">Participants</h5>
              <p v-if="me" class="roster__hint">
                <i class="fa-solid fa-camera"></i>
                Touche ton jeton pour {{ me.avatar_url ? 'changer' : 'ajouter' }} ta photo
              </p>
              <div class="roster__grid">
                <div
                    v-for="player in players"
                    :key="player.id"
                    class="player-token"
                    :class="{
                      'is-offline': player.online === false,
                      'is-ready': player.is_ready,
                      'is-mine': player.id === playerId,
                    }"
                    :role="player.id === playerId ? 'button' : undefined"
                    :tabindex="player.id === playerId ? 0 : undefined"
                    :aria-label="player.id === playerId ? 'Changer ma photo' : undefined"
                    @click="player.id === playerId && (showAvatarEditor = true)"
                    @keydown.enter.prevent="player.id === playerId && (showAvatarEditor = true)"
                >
                  <span v-if="player.id === hostId" class="player-token__crown">
                    <i class="fa-solid fa-crown"></i>
                  </span>
                  <span v-if="player.is_ready" class="player-token__stamp">
                    <i class="fa-solid fa-check"></i>
                  </span>
                  <div class="player-token__avatar">
                    <PlayerAvatar :pseudo="player.pseudo" :url="player.avatar_url" :letters="1" />
                    <span class="player-token__online" :class="player.online === false ? 'is-off' : 'is-on'"></span>
                    <span v-if="player.id === playerId" class="player-token__camera">
                      <i class="fa-solid fa-camera"></i>
                    </span>
                  </div>
                  <div class="player-token__name">{{ player.pseudo }}</div>
                  <button
                      v-if="canKick(player)"
                      type="button"
                      class="player-token__kick"
                      :aria-label="`${isHost ? 'Exclure' : 'Retirer'} ${player.pseudo} du salon`"
                      :title="`${isHost ? 'Exclure' : 'Retirer'} ${player.pseudo} du salon`"
                      @click.stop="kickTarget = player"
                  >
                    <i class="fa-solid fa-user-xmark"></i> {{ isHost ? 'Exclure' : 'Retirer' }}
                  </button>
                </div>
              </div>
              <p v-if="isDelegate" class="roster__hint delegate-hint" role="status">
                <i class="fa-solid fa-crown"></i>
                L'hôte ({{ hostPseudo }}) est hors ligne : tu peux régler la partie, verrouiller le salon,
                retirer les absents et lancer à sa place.
              </p>
              <p v-else-if="delegatePseudo && !isHost" class="roster__hint delegate-hint" role="status">
                <i class="fa-solid fa-crown"></i>
                L'hôte ({{ hostPseudo }}) est hors ligne : {{ delegatePseudo }} mène le salon à sa place.
              </p>
            </div>

            <!-- Mode de jeu -->
            <div v-if="gameStatus === 'waiting'" class="game-mode-panel">
              <h5 class="roster__title">Mode de jeu</h5>

              <template v-if="canLead">
                <div v-if="enabledModes.length > 1" class="mode-toggle">
                  <button
                      type="button"
                      class="mode-toggle__btn"
                      :class="{ 'is-active': gameMode === 'random' }"
                      @click="gameMode = 'random'; handleUpdateSettings()"
                  >
                    <i class="fa-solid fa-shuffle"></i> Aléatoire
                  </button>
                  <button
                      type="button"
                      class="mode-toggle__btn"
                      :class="{ 'is-active': gameMode === 'cosmos' }"
                      @click="gameMode = 'cosmos'; handleUpdateSettings()"
                  >
                    <i class="fa-solid fa-globe"></i> Cosmos imposé
                  </button>
                </div>
                <p v-else class="mode-readonly">
                  <i :class="gameMode === 'cosmos' ? 'fa-solid fa-globe' : 'fa-solid fa-shuffle'"></i>
                  {{ gameMode === 'cosmos' ? 'Cosmos imposé' : 'Univers aléatoires' }}
                </p>

                <div v-if="gameMode === 'cosmos'" class="mode-cosmos">
                  <select
                      v-model="cosmosId"
                      class="form-select mode-cosmos__select"
                      @change="handleUpdateSettings"
                  >
                    <option :value="null" disabled>— Choisir un cosmos —</option>
                    <option
                        v-for="c in cosmosOptions"
                        :key="c.id"
                        :value="c.id"
                        :disabled="c.playable_universe_count < pairsNeeded"
                    >
                      {{ c.name }} — {{ c.playable_universe_count }} binôme(s) possible(s)
                    </option>
                  </select>
                  <p class="mode-cosmos__hint">
                    Il faut au moins {{ pairsNeeded }} univers jouables dans le cosmos
                    ({{ players.length }} joueur{{ players.length > 1 ? 's' : '' }}).
                  </p>
                  <UniverseSheet v-if="selectedCosmos" :cosmos="selectedCosmos" compact heading-tag="h6" class="mode-cosmos__sheet" />
                  <button v-if="cosmosOptions.length" type="button" class="mode-cosmos__browse" @click="openUniverses">
                    <i class="fa-solid fa-book-open"></i> Voir les fiches des univers
                  </button>
                </div>
              </template>

              <template v-else>
                <p class="mode-readonly">
                  <i :class="gameMode === 'cosmos' ? 'fa-solid fa-globe' : 'fa-solid fa-shuffle'"></i>
                  {{ gameMode === 'cosmos'
                      ? `Cosmos imposé${selectedCosmos ? ' — ' + selectedCosmos.name : ''}`
                      : 'Univers aléatoires' }}
                </p>
                <UniverseSheet
                    v-if="gameMode === 'cosmos' && selectedCosmos"
                    :cosmos="selectedCosmos"
                    compact
                    heading-tag="h6"
                    class="mode-cosmos__sheet"
                />
              </template>

              <!-- Aide commune : où chercher, sans dire quels univers sont en jeu -->
              <h5 class="roster__title eliminated-options__title">Pendant la partie</h5>
              <div v-if="canLead" class="mode-toggle eliminated-options">
                <button
                    type="button"
                    class="mode-toggle__btn"
                    :class="{ 'is-active': showGameUniverses }"
                    :aria-pressed="showGameUniverses"
                    @click="showGameUniverses = !showGameUniverses; handleUpdateSettings()"
                >
                  <i class="fa-solid fa-magnifying-glass"></i> Univers à investiguer
                </button>
              </div>
              <p class="mode-readonly eliminated-options__hint">
                <template v-if="showGameUniverses">🔎 Tout le monde voit les univers possibles, sans savoir lesquels sont en jeu.</template>
                <template v-else>Les univers possibles ne sont pas montrés.</template>
              </p>

              <!-- Joueurs éliminés : de quoi les occuper jusqu'à la fin -->
              <h5 class="roster__title eliminated-options__title">Joueurs éliminés</h5>
              <div v-if="canLead" class="mode-toggle eliminated-options">
                <button
                    type="button"
                    class="mode-toggle__btn"
                    :class="{ 'is-active': revealToEliminated }"
                    :aria-pressed="revealToEliminated"
                    @click="revealToEliminated = !revealToEliminated; handleUpdateSettings()"
                >
                  <i class="fa-solid fa-eye"></i> Vue omnisciente
                </button>
                <button
                    type="button"
                    class="mode-toggle__btn"
                    :class="{ 'is-active': bestQuestionVote }"
                    :aria-pressed="bestQuestionVote"
                    @click="bestQuestionVote = !bestQuestionVote; handleUpdateSettings()"
                >
                  <i class="fa-solid fa-star"></i> Vote meilleure question
                </button>
              </div>
              <p class="mode-readonly eliminated-options__hint">
                <template v-if="revealToEliminated">👁️ Un éliminé voit tous les personnages.</template>
                <template v-if="revealToEliminated && bestQuestionVote"><br></template>
                <template v-if="bestQuestionVote">⭐ Les éliminés votent pour la meilleure question de chaque round : +1 point pour son auteur.</template>
                <template v-if="!revealToEliminated && !bestQuestionVote">Les éliminés regardent la fin de la partie.</template>
              </p>
            </div>

            <div class="btn-actions-row mb-3">
              <button
                  v-if="gameStatus === 'waiting'"
                  type="button"
                  class="stamp-toggle stamp-toggle--icon-only"
                  :class="{ 'is-active': isCurrentPlayerReady }"
                  :aria-label="isCurrentPlayerReady ? 'Je ne suis plus prêt' : 'Je suis prêt !'"
                  :title="isCurrentPlayerReady ? 'Je ne suis plus prêt' : 'Je suis prêt !'"
                  :disabled="readyPending"
                  @click="handleReady"
              >
                <i :class="isCurrentPlayerReady
                  ? 'fa-solid fa-circle-xmark'
                  : 'fa-solid fa-circle-check'">
                </i>
              </button>

              <button
                  type="button"
                  class="cabinet-btn cabinet-btn--danger cabinet-btn--sm cabinet-btn--icon-only"
                  aria-label="Quitter le salon"
                  title="Quitter le salon"
                  @click="showLeaveModal = true"
              >
                <i class="fa-solid fa-right-from-bracket"></i>
              </button>
            </div>

            <!-- Fiches des univers : vignettes, puis la fiche choisie -->
            <BModal v-model="showUniverses" title="Fiches des univers" no-footer class="arcade-modal">
              <template v-if="universeDetail">
                <UniverseSheet :cosmos="universeDetail" heading-tag="h6" />
                <p v-if="canLead && !cosmosFeasible(universeDetail)" class="universe-modal__note">
                  {{ universeDetail.playable_universe_count }} binôme(s) possible(s), il en faut {{ pairsNeeded }}
                  pour {{ players.length }} joueur{{ players.length > 1 ? 's' : '' }}.
                </p>
                <div class="universe-modal__actions">
                  <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="universeDetail = null">
                    <i class="fa-solid fa-arrow-left"></i> Toutes les fiches
                  </button>
                  <button
                      v-if="canLead && universeDetail.id !== cosmosId"
                      type="button"
                      class="cabinet-btn cabinet-btn--sm"
                      :disabled="!cosmosFeasible(universeDetail)"
                      @click="chooseCosmos(universeDetail)"
                  >
                    <i class="fa-solid fa-check"></i> Choisir cet univers
                  </button>
                </div>
              </template>
              <UniverseGallery v-else :cosmos="cosmosOptions" :selected-id="cosmosId" @open="universeDetail = $event" />
            </BModal>

            <BModal v-model="showLeaveModal" title="Quitter le salon" no-footer class="arcade-modal">
              <p class="text-center">Es-tu sûr de vouloir quitter le salon ?</p>
              <p class="text-center text-muted small">Tu devras rejoindre avec le code pour revenir.</p>
              <div class="text-center mt-3 btn-modal">
                <button type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" @click="handleLeaveRoom">
                  <i class="fa-solid fa-right-from-bracket"></i> Quitter
                </button>
                <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="showLeaveModal = false">
                  Annuler
                </button>
              </div>
            </BModal>

            <BModal v-model="showKickModal" :title="isHost ? 'Exclure un joueur' : 'Retirer un absent'" no-footer class="arcade-modal">
              <p class="text-center">
                {{ isHost ? 'Exclure' : 'Retirer' }} <strong>{{ kickTarget?.pseudo }}</strong> du salon ?
              </p>
              <p v-if="!isHost && kickTarget?.id === hostId" class="text-center small">
                C'est l'hôte : tu deviendras l'hôte du salon.
              </p>
              <p class="text-center text-muted small">
                <template v-if="isLocked">Le salon est verrouillé : il ne pourra pas revenir.</template>
                <template v-else>Il pourra revenir avec le code, sauf si tu verrouilles le salon.</template>
              </p>
              <div class="text-center mt-3 btn-modal kick-modal__actions">
                <button type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" :disabled="kicking" @click="handleKick(false)">
                  <i class="fa-solid fa-user-xmark"></i> {{ isHost ? 'Exclure' : 'Retirer' }}
                </button>
                <button v-if="!isLocked" type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" :disabled="kicking" @click="handleKick(true)">
                  <i class="fa-solid fa-lock"></i> {{ isHost ? 'Exclure' : 'Retirer' }} et verrouiller
                </button>
                <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="kickTarget = null">
                  Annuler
                </button>
              </div>
            </BModal>

            <!-- Bouton démarrer (hôte uniquement) -->
            <div class="text-center">
              <button
                  v-if="canLead && gameStatus === 'waiting' && !startingGame"
                  type="button"
                  class="play-btn"
                  :disabled="!!startBlockedReason"
                  @click="handleStartGame"
              >
                <i class="fa-solid fa-play"></i> Démarrer la partie
              </button>

              <p v-if="canLead && gameStatus === 'waiting' && startBlockedReason" class="start-blocked">
                <i class="fa-solid fa-circle-info"></i> {{ startBlockedReason }}
              </p>

              <BAlert
                  v-if="!canLead && gameStarting"
                  :model-value="true"
                  variant="warning"
                  class="text-center mb-0"
              >
                <BSpinner small class="me-2" />
                La partie démarre …
              </BAlert>
            </div>
          </div>
        </BCol>
      </BRow>

      <AvatarEditor
          v-model="showAvatarEditor"
          :player="me"
          @updated="url => { setAvatar(playerId, url); updateProfilePlayer({ avatar_url: url }) }"
      />

      <PasswordPromptModal v-model="showPasswordPrompt" />

      <!-- Chat commun : déplié par défaut hors salon, replié dès qu'on en rejoint un -->
      <LobbyChat :player-id="playerId" :is-in-room="!!gameCode" />

      <!-- Modal créer -->
      <BModal v-model="showCreateModal" title="Créer une partie" no-footer class="arcade-modal">
        <!-- L'alerte de la page est masquée par la modale : on la répète ici -->
        <div v-if="error" class="arcade-alert mb-3" role="alert">
          <i class="fa-solid fa-triangle-exclamation"></i> {{ error }}
          <router-link v-if="protectedPseudo" :to="{ name: 'Login', query: { pseudo: protectedPseudo } }" class="login-link">
            Se connecter
          </router-link>
        </div>
        <div class="mb-3">
          <label class="form-label">Votre nom :</label>
          <BFormInput
              v-model="playerName"
              placeholder="Entrez votre nom"
              :readonly="isLoggedIn"
              @keyup.enter="handleCreateGame"
          />
          <p v-if="!isLoggedIn" class="pseudo-hint">
            Déjà un profil protégé ? <router-link :to="{ name: 'Login' }">Connecte-toi</router-link>
          </p>
          <p class="pseudo-hint pseudo-hint--privacy">
            Pseudo visible des joueurs et gardé dans l'historique ·
            <router-link :to="{ name: 'Legal' }" target="_blank">Tes données</router-link>
          </p>
        </div>
        <div class="text-center">
          <button type="button" class="cabinet-btn cabinet-btn--sm" :disabled="entering" @click="handleCreateGame">Créer</button>
          <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="showCreateModal = false">Annuler</button>
        </div>
      </BModal>

      <!-- Modal rejoindre -->
      <BModal v-model="showJoinModal" title="Rejoindre une partie" no-footer class="arcade-modal">
        <!-- L'alerte de la page est masquée par la modale : on la répète ici -->
        <div v-if="error" class="arcade-alert mb-3" role="alert">
          <i class="fa-solid fa-triangle-exclamation"></i> {{ error }}
          <router-link v-if="protectedPseudo" :to="{ name: 'Login', query: { pseudo: protectedPseudo } }" class="login-link">
            Se connecter
          </router-link>
        </div>
        <div class="mb-3">
          <label class="form-label">Votre nom :</label>
          <BFormInput
              v-model="playerName"
              placeholder="Entrez votre nom"
              :readonly="isLoggedIn"
          />
          <p v-if="isLoggedIn" class="pseudo-hint">Pseudo de ton profil.</p>
          <p v-else class="pseudo-hint">
            Déjà un profil protégé ? <router-link :to="{ name: 'Login' }">Connecte-toi</router-link>
          </p>
          <p class="pseudo-hint pseudo-hint--privacy">
            Pseudo visible des joueurs et gardé dans l'historique ·
            <router-link :to="{ name: 'Legal' }" target="_blank">Tes données</router-link>
          </p>
        </div>
        <div class="mb-3">
          <label class="form-label">Code de la partie :</label>
          <BFormInput
              v-model="codeToJoin"
              placeholder="Entrez le code"
              @keyup.enter="handleJoinGame"
          />
        </div>
        <div class="text-center">
          <button type="button" class="cabinet-btn cabinet-btn--sm" :disabled="entering" @click="handleJoinGame">Rejoindre</button>
          <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="showJoinModal = false">Annuler</button>
        </div>
      </BModal>

      <!-- Modal rejoindre partie en cours -->
      <BModal v-model="showRejoinModal" title="Partie en cours" no-footer no-close-on-backdrop no-close-on-esc class="arcade-modal">
        <div class="text-center py-2">
          <p class="fs-5 mb-1">Tu as une partie en cours !</p>
          <p class="text-muted small mb-4">
            Code : <strong>{{ pendingGameCode }}</strong>
          </p>
          <div v-if="!confirmingAbandon" class="d-flex justify-content-center gap-3">
            <button type="button" class="play-btn play-btn--sm" @click="handleRejoinGame">
              <i class="fa-solid fa-play me-2"></i> Reprendre la partie
            </button>
            <button type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" @click="confirmingAbandon = true">
              <i class="fa-solid fa-trash me-2"></i> Abandonner
            </button>
          </div>
          <template v-else>
            <p class="abandon-warning">
              Quitter définitivement la partie ? Ton binôme est éliminé avec toi et tu marques 0 point ;
              les autres continuent sans vous.
            </p>
            <p v-if="abandonError" class="abandon-error" role="alert">{{ abandonError }}</p>
            <div class="d-flex justify-content-center gap-3 flex-wrap">
              <button type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" :disabled="abandoning" @click="handleAbandonGame">
                <BSpinner v-if="abandoning" small class="me-2" />
                <i v-else class="fa-solid fa-door-open me-2"></i> Quitter la partie
              </button>
              <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" :disabled="abandoning" @click="confirmingAbandon = false">
                Retour
              </button>
            </div>
          </template>
        </div>
      </BModal>

      <ProfileSwitchModal v-model="switchedAway" :player="switchedPlayer" />
    </BContainer>
  </div>
</template>

<style scoped>
.pseudo-hint {
  margin: 0.35rem 0 0;
  font-size: 0.85rem;
  opacity: 0.8;
}

.pseudo-hint--privacy {
  margin-top: 0.15rem;
  font-size: 0.75rem;
  line-height: 1.35;
}

.login-link {
  margin-left: 0.4rem;
  font-weight: 700;
  color: inherit;
  text-decoration: underline;
}

.arcade-page {
  font-family: 'Baloo 2', system-ui, sans-serif;
  min-height: 100vh;
  padding-top: 1.5rem;
  padding-bottom: 2rem;
}

/* ── Titre enseigne ────────────────────────────────────────────── */
.arcade-title-wrap {
  text-align: center;
  margin: 2rem 0 2.5rem;
}

.arcade-title {
  /* Fluide : Press Start 2P n'a pas de point de coupure dans un mot,
     une taille fixe déborde du viewport sous ~360px. */
  font-size: clamp(1.25rem, 6.5vw, 1.9rem);
  margin-top: 0.75rem;
}

/* ── Boutons "borne d'arcade" ──────────────────────────────────── */
.page-alert {
  margin-bottom: 1.25rem;
}

.cabinet-buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 1.25rem;
  margin-bottom: 2.5rem;
}

/* ── QR code ──────────────────────────────────────────────────── */
.qr-toggle-wrap {
  display: flex;
  justify-content: center;
  margin: -0.5rem 0 1rem;
}

.qr-toggle {
  min-height: 44px;
  padding: 0 0.9rem;
  font-family: 'Baloo 2', sans-serif;
  font-weight: 700;
  font-size: 0.85rem;
  color: var(--arcade-blue-grey-dark);
  background: transparent;
  border: 2px solid var(--arcade-blue-grey);
  border-radius: 8px;
}

.qr-toggle-wrap {
  flex-wrap: wrap;
  gap: 0.5rem;
}

.lock-toggle.is-locked {
  color: #fff;
  background: var(--arcade-danger);
  border-color: var(--arcade-danger-dark);
}

.pill--locked {
  background: var(--arcade-danger);
  border-color: var(--arcade-danger-dark);
}

/* Hôte : exclure un joueur (cible tactile pleine largeur du jeton) */
.player-token__kick {
  align-self: stretch;
  min-height: 32px;
  margin-top: 0.15rem;
  padding: 0 0.3rem;
  font-family: 'Baloo 2', sans-serif;
  font-weight: 700;
  font-size: 0.75rem;
  color: var(--arcade-danger-dark);
  background: transparent;
  border: 2px solid var(--arcade-danger);
  border-radius: 8px;
}

.player-token__kick:hover,
.player-token__kick:focus-visible {
  color: #fff;
  background: var(--arcade-danger);
}

.kick-modal__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
}

/* ── Plateau / carte de salon ─────────────────────────────────── */
.board-card {
  margin-bottom: 1.5rem;
}

.lcd-screen {
  margin-bottom: 1.25rem;
}

/* Le code devient un bouton « copier » sans perdre le look écran LCD */
.lcd-code--copy {
  cursor: pointer;
  font: inherit;
  transition: box-shadow 0.15s ease, transform 0.1s ease;
}

.lcd-code--copy:hover {
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.6), 0 0 10px rgba(124, 255, 158, 0.45);
}

.lcd-code--copy:active {
  transform: translateY(1px);
}

.lcd-code--copy.is-copied {
  border-color: #7CFF9E;
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.6), 0 0 14px rgba(124, 255, 158, 0.7);
}

.lcd-copy-hint {
  font-family: 'Baloo 2', sans-serif;
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 1px;
  color: var(--arcade-taupe);
}

.lcd-code--copy.is-copied + .lcd-copy-hint {
  color: #4caf7d;
}

.status-pills {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.6rem;
  margin-bottom: 1.5rem;
}

.roster__title {
  text-align: center;
  color: var(--arcade-blue-grey-dark);
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 1px;
  font-size: 0.85rem;
  margin-bottom: 0.9rem;
}

.roster__hint {
  margin: -0.4rem 0 0.75rem;
  text-align: center;
  font-size: 0.8rem;
  color: var(--arcade-blue-grey-dark);
}

/* Mon jeton : ouvre l'éditeur de photo */
.player-token.is-mine {
  cursor: pointer;
}

.player-token.is-mine:focus-visible {
  outline: 3px solid var(--arcade-gold);
  outline-offset: 2px;
}

.player-token__camera {
  position: absolute;
  bottom: -2px;
  left: -2px;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  font-size: 0.55rem;
  font-family: system-ui, sans-serif;
  color: #4a2f00;
  background: var(--arcade-gold);
  border: 2px solid #fff;
  border-radius: 50%;
}

.roster__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(100px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1.5rem;
}

.btn-actions-row {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 0.75rem;
}

.stamp-toggle--icon-only,
.cabinet-btn--icon-only {
  width: 3rem;
  height: 3rem;
  padding: 0;
  margin: 0;
  font-size: 1.2rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.btn-modal {
  display: flex;
  justify-content: space-evenly;
  flex-direction: row-reverse;
}

/* ── Mode de jeu ──────────────────────────────────────────────── */
.game-mode-panel {
  margin-bottom: 1.25rem;
}

.mode-toggle {
  display: flex;
  gap: 0.5rem;
  justify-content: center;
  flex-wrap: wrap;
  margin-bottom: 0.75rem;
}

.mode-toggle__btn {
  flex: 1 1 140px;
  padding: 0.5rem 0.75rem;
  border: 2px solid var(--arcade-blue-grey-dark, #37474f);
  border-radius: 10px;
  background: transparent;
  font-weight: 700;
  font-size: 0.85rem;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.mode-toggle__btn.is-active {
  background: var(--arcade-blue-grey-dark, #37474f);
  color: #fff;
}

.eliminated-options__title {
  margin-top: 1rem;
}

.eliminated-options {
  margin-bottom: 0.4rem;
}

.mode-cosmos__select {
  margin-bottom: 0.4rem;
}

.mode-cosmos__sheet {
  margin-top: 0.6rem;
}

.mode-cosmos__browse {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  width: 100%;
  min-height: 44px;
  margin-top: 0.5rem;
  padding: 0.4rem 0.75rem;
  border: 2px dashed var(--arcade-blue-grey-dark, #37474f);
  border-radius: 10px;
  background: transparent;
  color: var(--arcade-blue-grey-dark, #37474f);
  font-weight: 700;
  font-size: 0.85rem;
  cursor: pointer;
}

.universe-modal__note {
  margin: 0.6rem 0 0;
  font-size: 0.85rem;
  color: #c62828;
  text-align: center;
}

.universe-modal__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
  margin-top: 0.85rem;
}

.universe-modal__actions .cabinet-btn {
  margin: 0;
}

.mode-cosmos__hint,
.mode-readonly {
  text-align: center;
  font-size: 0.8rem;
  color: var(--arcade-blue-grey-dark, #37474f);
  margin: 0;
}

.pill--orphan {
  border-color: var(--arcade-blue-grey);
  color: var(--arcade-blue-grey-dark);
}

.limits-hint,
.orphan-hint {
  margin: 0.6rem 0 0;
  font-size: 0.8rem;
  color: var(--arcade-blue-grey-dark);
  text-align: center;
}

.start-blocked {
  margin-top: 0.6rem;
  font-size: 0.85rem;
  color: #c62828;
  text-align: center;
}

/* Hôte absent : un membre mène le salon à sa place */
.delegate-hint {
  margin-top: 0.6rem;
  overflow-wrap: anywhere;
}

/* « Abandonner » : confirmation avant de quitter la partie */
.abandon-warning {
  margin: 0 0 1rem;
  font-size: 0.9rem;
  overflow-wrap: anywhere;
}

.abandon-error {
  margin: 0 0 0.75rem;
  font-size: 0.85rem;
  color: #c62828;
}
</style>
