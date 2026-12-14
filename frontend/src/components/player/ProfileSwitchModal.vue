<script setup>
import {useRouter} from 'vue-router'
import {BModal} from 'bootstrap-vue-next'
import {logout, profilePlayer} from '../../services/profile'

// Un autre onglet de ce navigateur a ouvert un autre profil, ou s'est déconnecté
// (audit QA-20). Le navigateur n'a qu'un profil à la fois : la page (salon ou
// partie) ne peut plus agir pour `player`. Elle a déjà fermé sa connexion temps
// réel ; cette fenêtre l'explique et propose de reprendre ou de partir.
const show = defineModel({type: Boolean, default: false})
const props = defineProps({
  // Joueur pour qui la page jouait : { id, pseudo }
  player: {type: Object, default: null},
})
const router = useRouter()

async function resume() {
  const pseudo = props.player?.pseudo
  show.value = false
  // La connexion exige d'être déconnecté : l'autre profil quitte ce navigateur
  if (profilePlayer.value) logout()
  await router.push({name: 'Login', query: pseudo ? {pseudo} : {}})
}

async function leave() {
  show.value = false
  await router.push({name: 'Home'})
}
</script>

<template>
  <BModal
      v-model="show"
      title="🔀 Autre profil ouvert"
      no-footer
      class="arcade-modal"
      no-close-on-backdrop
      no-close-on-esc
      no-header-close
      centered
  >
    <p v-if="profilePlayer" class="mb-2">
      Le profil <strong>{{ profilePlayer.pseudo }}</strong> vient d'être ouvert dans un autre onglet de ce navigateur.
    </p>
    <p v-else class="mb-2">
      Ce navigateur vient d'être déconnecté du profil <strong>{{ player?.pseudo }}</strong> dans un autre onglet.
    </p>
    <p class="text-muted small mb-0">
      Un navigateur ne joue qu'avec un profil à la fois : cette page ne peut plus jouer pour
      <strong>{{ player?.pseudo }}</strong>, qui apparaît maintenant hors ligne aux autres joueurs.
    </p>
    <div class="switch-actions">
      <button type="button" class="cabinet-btn cabinet-btn--sm" @click="resume">
        <i class="fa-solid fa-rotate-left"></i> Reprendre en tant que {{ player?.pseudo }}
      </button>
      <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="leave">
        Retour à l'accueil
      </button>
    </div>
    <p v-if="profilePlayer" class="text-muted small mt-2 mb-0 text-center">
      Reprendre déconnecte {{ profilePlayer.pseudo }} de ce navigateur.
    </p>
  </BModal>
</template>

<style scoped>
.switch-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
  margin-top: 1rem;
}
</style>
