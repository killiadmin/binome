<script setup>
// « Les univers à investiguer » : tous les univers que le tirage pouvait donner
// (GET /games/{game}/universes), en ronds sans texte ; un clic ouvre la fiche
// (bannière, nom, présentation). La liste ne dit jamais lesquels sont en jeu.

import { ref } from 'vue'
import { BModal } from 'bootstrap-vue-next'
import UniverseSheet from '../universe/UniverseSheet.vue'

defineProps({
  // [{ id, name, description, icon, image }] — `icon` / `image` = URL ou null
  universes: { type: Array, required: true },
})

const collapsed = ref(false)
const opened = ref(null)
const showSheet = ref(false)

function open(universe) {
  opened.value = universe
  showSheet.value = true
}

// Repli tant que l'univers n'a aucune image : ses initiales, sans l'article
// (« La petite sirène » → PS), pour distinguer les ronds entre eux.
const ARTICLES = new Set(['le', 'la', 'les', 'l', 'un', 'une', 'de', 'du', 'des', 'd', 'et', 'au', 'the', 'of', 'and'])
function initials(name) {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const main = words.filter((w) => !ARTICLES.has(w.toLowerCase()))
  return (main.length ? main : words).slice(0, 2).map((w) => w[0].toUpperCase()).join('')
}
</script>

<template>
  <section class="game-universes" aria-labelledby="game-universes-title">
    <h2 id="game-universes-title" class="game-universes__title">
      <button
          type="button"
          class="game-universes__toggle"
          :aria-expanded="!collapsed"
          aria-controls="game-universes-list"
          @click="collapsed = !collapsed"
      >
        Les univers à investiguer
        <i class="fa-solid" :class="collapsed ? 'fa-chevron-down' : 'fa-chevron-up'" aria-hidden="true"></i>
      </button>
    </h2>

    <ul v-show="!collapsed" id="game-universes-list" class="game-universes__list">
      <li v-for="u in universes" :key="u.id">
        <button type="button" class="universe-dot" :aria-label="`Voir l'univers ${u.name}`" @click="open(u)">
          <img v-if="u.icon || u.image" :src="u.icon || u.image" alt="" class="universe-dot__img" loading="lazy" />
          <span v-else aria-hidden="true">{{ initials(u.name) }}</span>
        </button>
      </li>
    </ul>

    <BModal v-model="showSheet" title="Univers à investiguer" no-footer class="arcade-modal" centered scrollable>
      <UniverseSheet v-if="opened" :cosmos="opened" heading-tag="h3" />
    </BModal>
  </section>
</template>

<style scoped>
.game-universes {
  margin: 0 1rem 1.25rem;
}

.game-universes__title {
  margin: 0 0 0.35rem;
  text-align: center;
}

.game-universes__toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  min-height: 44px;
  padding: 0 0.5rem;
  background: none;
  border: 0;
  color: var(--arcade-beige);
  font-family: 'Baloo 2', sans-serif;
  font-weight: 700;
  font-size: 0.95rem;
  cursor: pointer;
}

.game-universes__toggle i {
  font-size: 0.7rem;
  color: var(--arcade-taupe);
}

.game-universes__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
}

.universe-dot {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  padding: 0;
  overflow: hidden;
  border: 2px solid var(--arcade-blue-grey);
  border-radius: 50%;
  background: linear-gradient(135deg, var(--arcade-blue-grey), var(--arcade-blue-grey-dark));
  color: var(--arcade-beige);
  font-family: 'Baloo 2', sans-serif;
  font-weight: 800;
  font-size: 0.95rem;
  line-height: 1;
  cursor: pointer;
  transition: transform 0.12s ease, border-color 0.12s ease;
}

.universe-dot:hover,
.universe-dot:focus-visible {
  transform: scale(1.08);
  border-color: var(--arcade-gold);
}

/* `cover` : la bannière 16/9 sert de repli quand il n'y a pas d'image ronde. */
.universe-dot__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
</style>
