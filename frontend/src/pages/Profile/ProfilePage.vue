<script setup>
import {ref, computed, onMounted} from 'vue'
import {useRouter} from 'vue-router'
import {BFormInput} from 'bootstrap-vue-next'
import {profileService} from '../../services/profileService'
import {logout, setProfile, updateProfilePlayer, profilePlayer} from '../../services/profile'
import {resumeFromProfile} from '../../services/gameSession'
import {renewRealtimeToken, resetEcho} from '../../sockets/useReverb'
import PlayerAvatar from '../../components/player/PlayerAvatar.vue'
import AvatarEditor from '../../components/player/AvatarEditor.vue'
import ReactionEditor from '../../components/game/ReactionEditor.vue'
import {reactionService} from '../../services/reactionService'

// Page du profil connecté : photo, pseudo, mot de passe, partie en cours,
// parties jouées et emojis créés (privés / publics). Accessible seulement connecté (garde du routeur).

const router = useRouter()

const loading = ref(true)
const loadError = ref(null)
const current = ref(null)
const totals = ref(null)
const games = ref([])

const player = computed(() => profilePlayer.value)

async function load() {
  loading.value = true
  loadError.value = null
  try {
    const {data} = await profileService.show()
    updateProfilePlayer(data.player)
    current.value = data.current
    totals.value = data.totals
    games.value = data.games ?? []
  } catch (e) {
    if (e.response?.status === 401) {
      // Jeton révoqué (mot de passe posé depuis un autre appareil) ou profil supprimé
      logout()
      router.replace({name: 'Login', query: {pseudo: player.value?.pseudo}})
      return
    }
    loadError.value = 'Impossible de charger ton profil.'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  load()
  loadEmojis()
})

// ─── Partie / salon en cours ──────────────────────────────────────────────────
function resume() {
  const target = resumeFromProfile(player.value.id, current.value)
  if (!target) return
  resetEcho()
  router.push(target)
}

// ─── Photo ────────────────────────────────────────────────────────────────────
const showAvatarEditor = ref(false)

// ─── Mes emojis ───────────────────────────────────────────────────────────────
// Un emoji naît privé (moi seul l'envoie) ; un profil validé peut le rendre
// public (dans la barre de tous). L'admin peut en masquer.
const emojis = ref([])
const emojisLoading = ref(true)
const emojiError = ref(null)
const emojiMessage = ref(null)
const emojiBusy = ref(null)
const showReactionEditor = ref(false)

async function loadEmojis() {
  emojisLoading.value = true
  try {
    emojis.value = await reactionService.mine()
  } catch {
    emojiError.value = 'Impossible de charger tes emojis.'
  } finally {
    emojisLoading.value = false
  }
}

async function togglePublic(emoji) {
  if (emojiBusy.value) return
  emojiBusy.value = emoji.id
  emojiError.value = null
  emojiMessage.value = null
  try {
    const data = await reactionService.setPublic(emoji.id, player.value.id, !emoji.is_public)
    emojis.value = emojis.value.map((e) => (e.id === emoji.id ? data.reaction : e))
    emojiMessage.value = data.message
  } catch (e) {
    emojiError.value = e.response?.status === 429 ? 'Doucement : réessaie dans une minute.' : firstError(e)
  } finally {
    emojiBusy.value = null
  }
}

function onEmojiCreated(reaction) {
  emojis.value = [...emojis.value, {...reaction, is_enabled: true}]
}

// ─── Pseudo ───────────────────────────────────────────────────────────────────
const editingPseudo = ref(false)
const newPseudo = ref('')
const pseudoError = ref(null)
const pseudoSaving = ref(false)

function startRename() {
  newPseudo.value = player.value.pseudo
  pseudoError.value = null
  editingPseudo.value = true
}

async function saveRename() {
  pseudoError.value = null
  pseudoSaving.value = true
  try {
    const {data} = await profileService.rename(newPseudo.value.trim())
    setProfile(data.token, data.player)
    editingPseudo.value = false
  } catch (e) {
    pseudoError.value = e.response?.data?.errors?.pseudo?.[0] || e.response?.data?.message || "Le pseudo n'a pas pu être changé."
  } finally {
    pseudoSaving.value = false
  }
}

// ─── Mot de passe ─────────────────────────────────────────────────────────────
const pwd = ref({current: '', next: '', confirm: ''})
const pwdMode = ref(null) // null | 'set' | 'remove'
const pwdError = ref(null)
const pwdMessage = ref(null)
const pwdSaving = ref(false)

function openPwd(mode) {
  pwd.value = {current: '', next: '', confirm: ''}
  pwdError.value = null
  pwdMessage.value = null
  pwdMode.value = mode
}

function firstError(e) {
  const errors = e.response?.data?.errors
  if (errors) return Object.values(errors)[0]?.[0]
  if (e.response?.status === 429) return 'Trop de tentatives : réessaie dans une minute.'
  return e.response?.data?.message || 'Opération impossible.'
}

async function savePassword() {
  pwdError.value = null
  if (pwdMode.value === 'set') {
    if (pwd.value.next.length < 6) return (pwdError.value = 'Le mot de passe doit faire au moins 6 caractères.')
    if (pwd.value.next !== pwd.value.confirm) return (pwdError.value = 'Les deux mots de passe ne correspondent pas.')
  }
  pwdSaving.value = true
  try {
    const {data} = pwdMode.value === 'set'
        ? await profileService.setPassword(pwd.value.next, pwd.value.current)
        : await profileService.removePassword(pwd.value.current)
    setProfile(data.token, data.player)
    // Mot de passe posé : le serveur a fermé les connexions ouvertes avec l'ancien jeton
    if (pwdMode.value === 'set') renewRealtimeToken()
    pwdMessage.value = data.message
    pwdMode.value = null
  } catch (e) {
    pwdError.value = firstError(e)
  } finally {
    pwdSaving.value = false
  }
}

// ─── Suppression du profil (droit à l'effacement) ────────────────────────────
// Le serveur anonymise le profil (ses parties restent dans l'historique des
// autres sous « Joueur supprimé ») ou le supprime s'il n'a jamais joué.
const eraseOpen = ref(false)
const erasePassword = ref('')
const eraseError = ref(null)
const erasing = ref(false)
const erasedMessage = ref(null)

function openErase() {
  erasePassword.value = ''
  eraseError.value = null
  eraseOpen.value = true
}

async function confirmErase() {
  eraseError.value = null
  erasing.value = true
  try {
    const {data} = await profileService.destroy(erasePassword.value)
    erasedMessage.value = data.message
    current.value = null
    logout()
    resetEcho()
    // Les sections du profil disparaissent : le message est en haut de page
    window.scrollTo({top: 0, behavior: 'instant'})
  } catch (e) {
    eraseError.value = firstError(e)
  } finally {
    erasing.value = false
  }
}

// ─── Déconnexion ──────────────────────────────────────────────────────────────
function handleLogout() {
  logout()
  router.push({name: 'Home'})
}

// ─── Affichage ────────────────────────────────────────────────────────────────
function fmtDay(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleDateString('fr-FR', {day: 'numeric', month: 'short', year: 'numeric'})
}

function gameStatus(g) {
  if (g.status === 'finished') return g.is_winner ? {label: 'Victoire', cls: 'pixel-chip--gold'} : {label: 'Terminée', cls: ''}
  return {label: 'En cours', cls: 'pixel-chip--danger'}
}
</script>

<template>
  <div class="arcade-page arcade-bg">
    <div class="profile-wrap">
      <div class="arcade-title-wrap">
        <h1 class="arcade-title">Profil</h1>
      </div>

      <div v-if="loadError" class="arcade-alert mb-3" role="alert">
        <i class="fa-solid fa-triangle-exclamation"></i> {{ loadError }}
      </div>

      <!-- Identité -->
      <section v-if="player" class="board-card profile-card">
        <div class="board-card__rivet board-card__rivet--tl"></div>
        <div class="board-card__rivet board-card__rivet--tr"></div>
        <div class="board-card__rivet board-card__rivet--bl"></div>
        <div class="board-card__rivet board-card__rivet--br"></div>

        <div class="identity">
          <button type="button" class="identity__avatar" aria-label="Changer ma photo" @click="showAvatarEditor = true">
            <PlayerAvatar :pseudo="player.pseudo" :url="player.avatar_url" :letters="2" />
            <span class="identity__camera"><i class="fa-solid fa-camera"></i></span>
          </button>

          <div class="identity__body">
            <template v-if="!editingPseudo">
              <div class="identity__pseudo">
                <span class="identity__name">{{ player.pseudo }}</span>
                <button
                    v-if="!player.is_admin"
                    type="button"
                    class="icon-btn"
                    aria-label="Changer de pseudo"
                    title="Changer de pseudo"
                    @click="startRename"
                >
                  <i class="fa-solid fa-pen"></i>
                </button>
              </div>
              <div class="identity__chips">
                <span v-if="player.is_admin" class="pixel-chip pixel-chip--gold">Admin</span>
                <template v-else>
                  <span v-if="player.admin_role === 'admin'" class="pixel-chip pixel-chip--gold" title="Administrateur désigné">Admin</span>
                  <span v-if="player.has_password" class="pixel-chip">🔒 Protégé</span>
                  <span v-else class="pixel-chip pixel-chip--danger">🔓 Public</span>
                </template>
                <template v-if="!player.admin_role">
                  <span v-if="player.is_validated" class="pixel-chip" title="Historique et emojis publics ouverts">✔ Validé</span>
                  <span v-else class="pixel-chip" title="L'administrateur doit valider ton profil pour ouvrir l'historique et les emojis publics">⏳ En attente de validation</span>
                </template>
              </div>
            </template>
            <form v-else class="rename" @submit.prevent="saveRename">
              <BFormInput v-model="newPseudo" maxlength="20" autocomplete="username" aria-label="Nouveau pseudo" />
              <div class="rename__actions">
                <button type="submit" class="cabinet-btn cabinet-btn--sm" :disabled="pseudoSaving || newPseudo.trim().length < 2">
                  Enregistrer
                </button>
                <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="editingPseudo = false">
                  Annuler
                </button>
              </div>
              <p v-if="pseudoError" class="text-danger small mt-2 mb-0">{{ pseudoError }}</p>
            </form>
          </div>
        </div>

        <div class="identity__links">
          <router-link v-if="player.admin_role" to="/admin" class="cabinet-btn cabinet-btn--sm">
            <i class="fa-solid fa-lock-open"></i> Administration
          </router-link>
          <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="handleLogout">
            <i class="fa-solid fa-right-from-bracket"></i> Se déconnecter
          </button>
        </div>
      </section>

      <!-- Partie / salon en cours -->
      <section v-if="current" class="board-card profile-card">
        <h2 class="board-card__title">
          {{ current.game_id ? 'Partie en cours' : 'Salon en cours' }}
        </h2>
        <p class="text-center mb-3">
          Salon <strong class="room-code">{{ current.room_code }}</strong>
          <template v-if="!current.game_id && current.room_game_id"> — une partie s'y joue, tu peux la regarder.</template>
        </p>
        <div class="text-center">
          <button type="button" class="play-btn play-btn--sm" @click="resume">
            <i class="fa-solid fa-play"></i> {{ current.game_id ? 'Rejoindre la partie' : 'Retourner au salon' }}
          </button>
        </div>
      </section>

      <!-- Mot de passe -->
      <section v-if="player" class="board-card profile-card">
        <h2 class="board-card__title">Mot de passe</h2>

        <p v-if="player.is_admin" class="mb-0 text-center">
          Ton profil s'ouvre avec le mot de passe d'administration, défini dans la configuration du serveur.
        </p>
        <template v-else>
          <p class="mb-3 text-center">
            <template v-if="player.has_password">Ton profil est protégé : ton mot de passe est demandé à chaque connexion.</template>
            <template v-else>Ton profil est public : n'importe qui peut s'y connecter avec ton pseudo.</template>
          </p>
          <p v-if="pwdMessage" class="text-success text-center small">{{ pwdMessage }}</p>

          <div v-if="!pwdMode" class="pwd-actions">
            <button type="button" class="cabinet-btn cabinet-btn--sm" @click="openPwd('set')">
              <i class="fa-solid fa-lock"></i> {{ player.has_password ? 'Changer' : 'Protéger mon profil' }}
            </button>
            <!-- Un administrateur désigné garde son mot de passe (refusé par le serveur) -->
            <button
                v-if="player.has_password && player.admin_role !== 'admin'"
                type="button"
                class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm"
                @click="openPwd('remove')"
            >
              <i class="fa-solid fa-lock-open"></i> Retirer
            </button>
          </div>

          <form v-else class="pwd-form" @submit.prevent="savePassword">
            <BFormInput
                v-if="player.has_password"
                v-model="pwd.current"
                type="password"
                autocomplete="current-password"
                placeholder="Mot de passe actuel"
            />
            <template v-if="pwdMode === 'set'">
              <BFormInput v-model="pwd.next" type="password" autocomplete="new-password" placeholder="Nouveau mot de passe (6 min.)" />
              <BFormInput v-model="pwd.confirm" type="password" autocomplete="new-password" placeholder="Confirme le mot de passe" />
              <p class="text-muted small mb-0">Tes autres appareils connectés à ce profil seront déconnectés.</p>
            </template>
            <p v-if="pwdError" class="text-danger small mb-0">{{ pwdError }}</p>
            <div class="pwd-actions">
              <button
                  type="submit"
                  class="cabinet-btn cabinet-btn--sm"
                  :class="{ 'cabinet-btn--danger': pwdMode === 'remove' }"
                  :disabled="pwdSaving"
              >
                {{ pwdMode === 'set' ? 'Enregistrer' : 'Retirer le mot de passe' }}
              </button>
              <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="pwdMode = null">
                Annuler
              </button>
            </div>
          </form>
        </template>
      </section>

      <!-- Parties -->
      <section v-if="player" class="board-card profile-card">
        <h2 class="board-card__title">Mes parties</h2>

        <div v-if="totals" class="totals">
          <div class="totals__item"><span class="totals__value">{{ totals.games_played }}</span> jouée{{ totals.games_played > 1 ? 's' : '' }}</div>
          <div class="totals__item"><span class="totals__value">{{ totals.wins }}</span> victoire{{ totals.wins > 1 ? 's' : '' }}</div>
          <div class="totals__item"><span class="totals__value">{{ totals.total_score }}</span> point{{ totals.total_score > 1 ? 's' : '' }}</div>
        </div>

        <p v-if="loading" class="text-center mb-0"><i class="fa-solid fa-spinner fa-spin"></i></p>
        <p v-else-if="!games.length" class="text-center mb-0">Aucune partie pour l'instant.</p>
        <ul v-else class="games">
          <li v-for="g in games" :key="g.game_id" class="games__row">
            <div class="games__main">
              <span class="games__date">{{ fmtDay(g.played_at) }}</span>
              <span v-if="g.room_code" class="games__room">· {{ g.room_code }}</span>
              <div v-if="g.character_name" class="games__character">{{ g.character_name }}</div>
            </div>
            <div class="games__side">
              <span class="pixel-chip" :class="gameStatus(g).cls">{{ gameStatus(g).label }}</span>
              <span class="games__score">{{ g.score }} pt{{ g.score > 1 ? 's' : '' }}</span>
              <router-link
                  v-if="g.status === 'finished'"
                  :to="{ name: 'History', query: { partie: g.game_id } }"
                  class="icon-btn"
                  aria-label="Voir la partie dans l'historique"
                  title="Voir dans l'historique"
              >
                <i class="fa-solid fa-chevron-right"></i>
              </router-link>
            </div>
          </li>
        </ul>
      </section>

      <!-- Emojis créés -->
      <section v-if="player" class="board-card profile-card">
        <h2 class="board-card__title">Mes emojis</h2>

        <p class="text-center small mb-3">
          Un emoji est privé à sa création : toi seul peux l'envoyer, tout le monde le voit passer en partie.
          <template v-if="player.is_validated">Rendu public, il rejoint la barre de tous les joueurs.</template>
          <template v-else>L'administrateur doit valider ton profil pour que tu puisses en rendre un public.</template>
        </p>
        <p v-if="emojiMessage" class="text-success text-center small">{{ emojiMessage }}</p>
        <p v-if="emojiError" class="text-danger text-center small">{{ emojiError }}</p>

        <p v-if="emojisLoading" class="text-center mb-0"><i class="fa-solid fa-spinner fa-spin"></i></p>
        <p v-else-if="!emojis.length" class="text-center mb-3">Aucun emoji pour l'instant.</p>
        <ul v-else class="emojis">
          <li v-for="e in emojis" :key="e.id" class="emojis__row" :class="{ 'is-hidden': !e.is_enabled }">
            <img :src="e.url" :alt="e.name" class="emojis__img" loading="lazy" />
            <div class="emojis__main">
              <span class="emojis__name">{{ e.name }}</span>
              <div class="emojis__chips">
                <span v-if="e.is_public" class="pixel-chip pixel-chip--gold">Public</span>
                <span v-else class="pixel-chip">🔒 Privé</span>
                <span v-if="!e.is_enabled" class="pixel-chip pixel-chip--danger" title="Masqué par l'administrateur">Masqué</span>
              </div>
            </div>
            <button
                v-if="e.is_public || player.is_validated"
                type="button"
                class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm emojis__toggle"
                :disabled="emojiBusy === e.id"
                @click="togglePublic(e)"
            >
              {{ e.is_public ? 'Rendre privé' : 'Rendre public' }}
            </button>
          </li>
        </ul>

        <div class="text-center">
          <button type="button" class="cabinet-btn cabinet-btn--sm" @click="showReactionEditor = true">
            <i class="fa-solid fa-plus"></i> Créer un emoji
          </button>
        </div>
      </section>

      <!-- Suppression du profil -->
      <section v-if="player && !player.is_admin" class="board-card profile-card">
        <h2 class="board-card__title">Supprimer mon profil</h2>
        <p class="text-center small" :class="{ 'mb-0': !eraseOpen }">
          Ton pseudo, ta photo, ton mot de passe, tes emojis, tes messages et tes +1 sont effacés.
          Tes parties restent dans l'historique des autres joueurs, sous « Joueur supprimé ».
          <router-link :to="{ name: 'Legal' }">Tes données</router-link>
        </p>
        <div v-if="!eraseOpen" class="pwd-actions">
          <button type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" @click="openErase">
            <i class="fa-solid fa-user-slash"></i> Supprimer mon profil
          </button>
        </div>
        <form v-else class="pwd-form" @submit.prevent="confirmErase">
          <p class="text-center fw-bold mb-0">C'est définitif : ton profil ne pourra pas être récupéré.</p>
          <BFormInput
              v-if="player.has_password"
              v-model="erasePassword"
              type="password"
              autocomplete="current-password"
              placeholder="Ton mot de passe"
          />
          <p v-if="eraseError" class="text-danger small mb-0" role="alert">{{ eraseError }}</p>
          <div class="pwd-actions">
            <button
                type="submit"
                class="cabinet-btn cabinet-btn--danger cabinet-btn--sm"
                :disabled="erasing || (player.has_password && !erasePassword)"
            >
              {{ erasing ? 'Suppression…' : 'Supprimer définitivement' }}
            </button>
            <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" :disabled="erasing" @click="eraseOpen = false">
              Annuler
            </button>
          </div>
        </form>
      </section>

      <section v-if="erasedMessage" class="board-card profile-card text-center" role="status">
        <p class="mb-3">{{ erasedMessage }}</p>
        <router-link :to="{ name: 'Home' }" class="cabinet-btn cabinet-btn--sm">Retour à l'accueil</router-link>
      </section>
    </div>

    <AvatarEditor
        v-if="player"
        v-model="showAvatarEditor"
        :player="player"
        @updated="url => updateProfilePlayer({ avatar_url: url })"
    />
    <ReactionEditor v-if="player" v-model="showReactionEditor" :player-id="player.id" @created="onEmojiCreated" />
  </div>
</template>

<style scoped>
.arcade-page {
  font-family: 'Baloo 2', system-ui, sans-serif;
  min-height: 100vh;
  padding: 1.5rem 1rem 2rem;
}

.profile-wrap {
  max-width: 560px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 1.75rem;
}

.arcade-title-wrap {
  text-align: center;
  margin: 1.5rem 0 0.25rem;
}

.arcade-title {
  font-size: clamp(1.25rem, 6.5vw, 1.9rem);
}

.profile-card {
  padding: 1.5rem 1.1rem;
}

/* ── Identité ─────────────────────────────────────────────── */
.identity {
  display: flex;
  align-items: center;
  gap: 1rem;
  min-width: 0;
}

.identity__avatar {
  position: relative;
  flex-shrink: 0;
  width: 80px;
  height: 80px;
  border-radius: 50%;
  border: 3px solid var(--arcade-blue-grey-dark);
  background: var(--arcade-taupe);
  color: var(--arcade-beige);
  font-family: 'Press Start 2P', cursive;
  font-size: 1rem;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
}

.identity__camera {
  position: absolute;
  right: -4px;
  bottom: -4px;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--arcade-blue-grey);
  border: 2px solid var(--arcade-beige);
  font-size: 0.7rem;
  display: flex;
  align-items: center;
  justify-content: center;
}

.identity__body {
  flex: 1;
  min-width: 0;
}

.identity__pseudo {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
}

.identity__name {
  font-weight: 800;
  font-size: 1.35rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.identity__chips {
  margin-top: 0.35rem;
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

/* « ⏳ En attente de validation » mesure 250 px en police pixel : à 320 px, elle
   élargissait la page (défilement horizontal). Elle passe à la ligne. */
.identity__chips .pixel-chip {
  max-width: 100%;
  white-space: normal;
}

.identity__links {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
  margin-top: 1.25rem;
}

.identity__links a {
  text-decoration: none;
}

.icon-btn {
  background: transparent;
  border: none;
  color: var(--arcade-blue-grey-dark);
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  flex-shrink: 0;
}

.icon-btn:hover {
  background: rgba(0, 0, 0, 0.06);
}

.rename__actions,
.pwd-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
  margin-top: 0.6rem;
}

.pwd-form {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.room-code {
  margin-left: 0.35rem;
  font-family: 'Press Start 2P', cursive;
  font-size: 0.8rem;
  letter-spacing: 2px;
}

/* ── Parties ──────────────────────────────────────────────── */
.totals {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 0.5rem;
  text-align: center;
  margin-bottom: 1rem;
}

.totals__item {
  font-size: 0.85rem;
  line-height: 1.2;
}

.totals__value {
  display: block;
  font-family: 'Press Start 2P', cursive;
  font-size: 1rem;
  margin-bottom: 0.3rem;
}

.games {
  list-style: none;
  margin: 0;
  padding: 0;
}

.games__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.55rem 0;
  border-top: 2px dashed rgba(0, 0, 0, 0.12);
}

.games__main {
  min-width: 0;
}

.games__date {
  font-weight: 700;
}

.games__room {
  opacity: 0.7;
  font-size: 0.85rem;
}

.games__character {
  font-size: 0.85rem;
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.games__side {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex-shrink: 0;
}

.games__score {
  font-weight: 700;
  font-size: 0.85rem;
  white-space: nowrap;
}

/* ── Mes emojis ───────────────────────────────────────────── */
.emojis {
  list-style: none;
  margin: 0 0 1rem;
  padding: 0;
}

.emojis__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
  padding: 0.55rem 0;
  border-top: 2px dashed rgba(0, 0, 0, 0.12);
}

.emojis__row.is-hidden .emojis__img {
  opacity: 0.45;
}

.emojis__img {
  flex-shrink: 0;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  object-fit: cover;
}

/* Moins de 130 px pour le nom (écran de 320 px) : le bouton passe dessous */
.emojis__main {
  flex: 1 1 130px;
  min-width: 0;
  text-align: left;
}

.emojis__name {
  display: block;
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.emojis__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
  margin-top: 0.2rem;
}

.emojis__chips .pixel-chip {
  max-width: 100%;
  white-space: normal;
}

.emojis__toggle {
  flex-shrink: 0;
  margin-left: auto;
  white-space: nowrap;
}
</style>
