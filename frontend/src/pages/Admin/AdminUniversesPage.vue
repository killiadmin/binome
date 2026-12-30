<script setup>
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue'
import { BContainer, BModal } from 'bootstrap-vue-next'
import { adminService } from '../../services/adminService'
import { characterService } from '../../services/characterService'
import UniverseSheet from '../../components/universe/UniverseSheet.vue'
import ImageDropzone from '../../components/cropper/ImageDropzone.vue'
import ImageCropperModal from '../../components/cropper/ImageCropperModal.vue'

// Deux sortes de fiches, même formulaire :
//  - cosmos (Disney, Films saga…) : image 16/9 et présentation, montrées dans le salon
//    et dans les règles (« Univers jouables ») pour les cosmos activés ;
//  - univers (Le Roi Lion, Matrix…) : image ronde, bannière 16/9 et présentation, montrées
//    pendant la partie (« Les univers à investiguer »). Tout y est facultatif.

const DESCRIPTION_MIN = 10
const DESCRIPTION_MAX = 600

// Images d'une fiche : champ de l'API → recadrage et taille enregistrée.
const IMAGES = {
  icon: { ratio: 1, width: 192, height: 192 },
  image: { ratio: 16 / 9, width: 960, height: 540 },
}

const kind = ref('cosmos') // 'cosmos' | 'universe'
const cosmos = ref([])
const universes = ref([])
const cosmosFilter = ref(null) // univers : id du cosmos affiché, null = tous
const loading = ref(true)
const error = ref(null)
const success = ref(null)

// Fiche en cours d'édition (une seule à la fois)
const editingId = ref(null)
const emptyImage = () => ({ file: null, preview: null, remove: false })
const form = reactive({ description: '', icon: emptyImage(), image: emptyImage() })
const saving = ref(false)

// Recadrage de l'image choisie
const cropSrc = ref(null)
const cropField = ref('image')
const showCropper = ref(false)

// Suppression
const confirmTarget = ref(null)
const deleting = ref(false)
const showConfirm = computed({
  get: () => confirmTarget.value !== null,
  set: (v) => { if (!v) confirmTarget.value = null },
})

const isUniverse = computed(() => kind.value === 'universe')

// Montrée aux joueurs : cosmos activé, ou univers ayant un binôme jouable.
const isActive = (item) => (isUniverse.value ? item.is_playable : item.is_enabled)

// Cosmos activés d'abord, puis par nom.
const sortedCosmos = computed(() =>
  [...cosmos.value].sort((a, b) => (b.is_enabled - a.is_enabled) || a.name.localeCompare(b.name, 'fr')),
)

// Fiches montrées aux joueurs d'abord, puis par nom.
const items = computed(() => {
  if (!isUniverse.value) return sortedCosmos.value
  return universes.value
    .filter((u) => cosmosFilter.value === null || u.cosmos_id === cosmosFilter.value)
    .sort((a, b) => (b.is_playable - a.is_playable) || a.name.localeCompare(b.name, 'fr'))
})

const isComplete = (u) => !!(u.description && u.icon && u.image)
const playableItems = computed(() => items.value.filter((u) => u.is_playable))
const completeCount = computed(() => playableItems.value.filter(isComplete).length)

const editing = computed(() => items.value.find((c) => c.id === editingId.value) ?? null)

const descriptionLength = computed(() => form.description.trim().length)
const descriptionValid = computed(() =>
  (isUniverse.value && descriptionLength.value === 0)
  || (descriptionLength.value >= DESCRIPTION_MIN && descriptionLength.value <= DESCRIPTION_MAX),
)

// Aperçu en direct de la fiche telle que la verront les joueurs.
const previewOf = (field) => (form[field].remove ? null : (form[field].preview || editing.value?.[field] || null))
const preview = computed(() => {
  if (!editing.value) return null
  return {
    name: editing.value.name,
    description: form.description.trim() || null,
    image: previewOf('image'),
  }
})

function hasSheet(c) {
  return !!c.description || !!c.image || !!c.icon
}

async function load() {
  loading.value = true
  error.value = null
  try {
    const [c, u] = await Promise.all([characterService.listCosmos(), characterService.listUniverses()])
    cosmos.value = c.data.cosmos ?? []
    universes.value = u.data.universes ?? []
  } catch (e) {
    error.value = e.response?.data?.message || 'Impossible de charger les univers.'
  } finally {
    loading.value = false
  }
}

function showKind(k) {
  if (kind.value === k) return
  cancelEdit()
  kind.value = k
  // Par défaut, les univers d'un cosmos que les joueurs peuvent choisir.
  if (isUniverse.value && cosmosFilter.value === null) {
    cosmosFilter.value = sortedCosmos.value.find((c) => c.is_enabled && c.universes_count > 0)?.id ?? null
  }
}

function flash(message) {
  success.value = message
  setTimeout(() => (success.value = null), 3000)
}

function resetImages() {
  for (const field of Object.keys(IMAGES)) {
    if (form[field].preview) URL.revokeObjectURL(form[field].preview)
    form[field] = emptyImage()
  }
}

function startEdit(c) {
  resetImages()
  editingId.value = c.id
  form.description = c.description ?? ''
  error.value = null
}

function cancelEdit() {
  resetImages()
  editingId.value = null
}

function onFile(field, file) {
  if (cropSrc.value) URL.revokeObjectURL(cropSrc.value)
  cropField.value = field
  cropSrc.value = URL.createObjectURL(file)
  showCropper.value = true
}

function onCropped(file) {
  const target = form[cropField.value]
  if (target.preview) URL.revokeObjectURL(target.preview)
  Object.assign(target, { file, preview: URL.createObjectURL(file), remove: false })
}

function removeImage(field) {
  if (form[field].preview) URL.revokeObjectURL(form[field].preview)
  form[field] = { ...emptyImage(), remove: true }
}

function applySheet(list, sheet) {
  const c = list.find((x) => x.id === sheet.id)
  if (c) Object.assign(c, sheet)
}

async function save() {
  if (!editing.value || saving.value || !descriptionValid.value) return
  saving.value = true
  error.value = null
  const payload = {
    description: form.description.trim(),
    iconFile: form.icon.file,
    imageFile: form.image.file,
    removeIcon: form.icon.remove,
    removeImage: form.image.remove,
  }
  try {
    if (isUniverse.value) {
      const { data } = await adminService.saveUniverseSheet(editing.value.id, payload)
      applySheet(universes.value, data.universe)
      flash(data.message)
    } else {
      const { data } = await adminService.saveCosmosSheet(editing.value.id, payload)
      applySheet(cosmos.value, data.cosmos)
      flash(data.message)
    }
    cancelEdit()
  } catch (e) {
    const errors = e.response?.data?.errors
    error.value = (errors && Object.values(errors)[0]?.[0]) || e.response?.data?.message || "L'enregistrement a échoué."
  } finally {
    saving.value = false
  }
}

async function confirmDelete() {
  const c = confirmTarget.value
  if (!c || deleting.value) return
  deleting.value = true
  error.value = null
  try {
    if (isUniverse.value) {
      const { data } = await adminService.saveUniverseSheet(c.id, { removeIcon: true, removeImage: true })
      applySheet(universes.value, data.universe)
      flash(`Fiche « ${c.name} » supprimée.`)
    } else {
      const { data } = await adminService.deleteCosmosSheet(c.id)
      applySheet(cosmos.value, data.cosmos)
      flash(data.message)
    }
    if (editingId.value === c.id) cancelEdit()
    confirmTarget.value = null
  } catch (e) {
    error.value = e.response?.data?.message || 'La suppression a échoué.'
  } finally {
    deleting.value = false
  }
}

onMounted(load)
onUnmounted(() => {
  resetImages()
  if (cropSrc.value) URL.revokeObjectURL(cropSrc.value)
})
</script>

<template>
  <BContainer class="admin-universes py-4">
    <h1 class="page-title">Fiches univers</h1>

    <div class="kind-toggle" role="group" aria-label="Fiches à modifier">
      <button type="button" class="kind-toggle__btn" :class="{ 'is-active': !isUniverse }" :aria-pressed="!isUniverse" @click="showKind('cosmos')">
        Cosmos
      </button>
      <button type="button" class="kind-toggle__btn" :class="{ 'is-active': isUniverse }" :aria-pressed="isUniverse" @click="showKind('universe')">
        Univers
      </button>
    </div>

    <p v-if="!isUniverse" class="page-subtitle">
      Courte présentation de chaque cosmos (Disney, Films saga…) : nom, image et quelques
      lignes pour que les joueurs sachent jusqu'où chercher. Elle s'affiche dans
      le salon quand l'hôte choisit un cosmos et dans les règles, rubrique
      « Univers jouables » — seulement pour les cosmos activés (onglet Parties).
    </p>
    <p v-else class="page-subtitle">
      Univers d'un cosmos (Le Roi Lion, Matrix…), montrés pendant la partie dans « Les univers
      à investiguer » : l'image ronde, puis la bannière et la description au clic. Seuls les
      univers ayant au moins un binôme jouable y apparaissent. Ne cite pas les personnages du
      jeu dans la description.
    </p>

    <div class="toolbar">
      <select v-if="isUniverse" v-model="cosmosFilter" class="input cosmos-filter" aria-label="Cosmos affiché" @change="cancelEdit">
        <option :value="null">Tous les cosmos</option>
        <option v-for="c in sortedCosmos" :key="c.id" :value="c.id">
          {{ c.name }} ({{ c.universes_count }}){{ c.is_enabled ? '' : ' — désactivé' }}
        </option>
      </select>
      <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" :disabled="loading" @click="load">
        <i class="fa-solid fa-rotate-right"></i> Rafraîchir
      </button>
    </div>

    <p v-if="error" class="alert-line alert-line--error">{{ error }}</p>
    <p v-if="success" class="alert-line alert-line--success">{{ success }}</p>
    <p v-if="loading" class="muted">Chargement…</p>
    <p v-else-if="items.length === 0" class="muted">
      {{ isUniverse ? 'Aucun univers dans ce cosmos' : 'Aucun cosmos pour le moment' }} (création : onglet Binômes).
    </p>
    <p v-else-if="isUniverse" class="muted">
      {{ completeCount }} / {{ playableItems.length }} fiche{{ playableItems.length > 1 ? 's' : '' }}
      complète{{ playableItems.length > 1 ? 's' : '' }} parmi les univers jouables
    </p>

    <ul v-if="!loading && items.length" class="universe-list">
      <li v-for="c in items" :key="c.id" class="universe-item" :class="{ 'is-editing': editingId === c.id }">
        <div class="universe-row">
          <span class="universe-thumb" :class="{ 'universe-thumb--round': isUniverse }">
            <img v-if="isUniverse ? c.icon : c.image" :src="isUniverse ? c.icon : c.image" alt="" loading="lazy" />
            <i v-else class="fa-solid fa-earth-europe" aria-hidden="true"></i>
          </span>
          <div class="universe-info">
            <span class="universe-name">{{ c.name }}</span>
            <span class="universe-tags">
              <template v-if="isUniverse">
                <span class="tag" :class="isActive(c) ? 'tag--on' : 'tag--off'">{{ isActive(c) ? 'Jouable' : 'Non jouable' }}</span>
                <span v-if="isComplete(c)" class="tag tag--on">Fiche complète</span>
                <template v-else>
                  <span v-if="!c.icon" class="tag tag--off">Sans image ronde</span>
                  <span v-if="!c.image" class="tag tag--off">Sans bannière</span>
                  <span v-if="!c.description" class="tag tag--off">Sans description</span>
                </template>
              </template>
              <template v-else>
                <span class="tag" :class="isActive(c) ? 'tag--on' : 'tag--off'">{{ isActive(c) ? 'Activé' : 'Désactivé' }}</span>
                <span class="tag" :class="hasSheet(c) ? 'tag--on' : 'tag--off'">{{ hasSheet(c) ? 'Fiche' : 'Sans fiche' }}</span>
                <span v-if="hasSheet(c) && !c.image" class="tag tag--off">Sans image</span>
              </template>
            </span>
          </div>
          <div v-if="editingId !== c.id" class="universe-actions">
            <button type="button" class="cabinet-btn cabinet-btn--sm" @click="startEdit(c)">
              <i class="fa-solid" :class="hasSheet(c) ? 'fa-pen' : 'fa-plus'"></i>
              {{ hasSheet(c) ? 'Modifier' : 'Créer la fiche' }}
            </button>
            <button
                v-if="hasSheet(c)"
                type="button"
                class="icon-btn icon-btn--danger"
                :aria-label="`Supprimer la fiche ${c.name}`"
                @click="confirmTarget = c"
            >
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>

        <!-- Édition -->
        <form v-if="editingId === c.id" class="sheet-form" @submit.prevent="save">
          <label class="field-label" :for="`sheet-desc-${c.id}`">
            Présentation <span v-if="isUniverse" class="muted">(facultative)</span>
          </label>
          <textarea
              :id="`sheet-desc-${c.id}`"
              v-model="form.description"
              class="input textarea"
              rows="5"
              :maxlength="DESCRIPTION_MAX"
              :placeholder="isUniverse
                ? 'Ex : film d’animation de 1994, dans la savane africaine…'
                : 'Ex : les grands classiques que tout le monde connaît, rien de confidentiel…'"
          ></textarea>
          <span class="counter" :class="{ 'is-bad': form.description.trim() && !descriptionValid }">
            {{ descriptionLength }} / {{ DESCRIPTION_MAX }} caractères (au moins {{ DESCRIPTION_MIN }})
          </span>

          <template v-if="isUniverse">
            <span class="field-label">Image ronde <span class="muted">(recadrée en carré, montrée en cercle)</span></span>
            <div class="icon-field">
              <span class="universe-thumb universe-thumb--round universe-thumb--large">
                <img v-if="previewOf('icon')" :src="previewOf('icon')" alt="Aperçu de l'image ronde" />
                <i v-else class="fa-solid fa-earth-europe" aria-hidden="true"></i>
              </span>
              <ImageDropzone class="icon-field__drop" :disabled="saving" @file="onFile('icon', $event)" />
            </div>
            <button v-if="previewOf('icon')" type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm remove-image" @click="removeImage('icon')">
              <i class="fa-solid fa-image"></i> Retirer l'image ronde
            </button>
          </template>

          <span class="field-label">{{ isUniverse ? 'Bannière' : 'Image' }} <span class="muted">(facultative, recadrée en 16/9)</span></span>
          <ImageDropzone hint="PNG, JPG, GIF ou WEBP — recadrage 16/9 à l’étape suivante" :disabled="saving" @file="onFile('image', $event)" />
          <button v-if="previewOf('image')" type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm remove-image" @click="removeImage('image')">
            <i class="fa-solid fa-image"></i> {{ isUniverse ? 'Retirer la bannière' : "Retirer l'image" }}
          </button>

          <span class="field-label">Aperçu</span>
          <div class="preview">
            <UniverseSheet v-if="preview" :cosmos="preview" heading-tag="h3" />
          </div>

          <div class="form-actions">
            <button type="submit" class="cabinet-btn cabinet-btn--sm" :disabled="saving || !descriptionValid">
              <i class="fa-solid fa-floppy-disk"></i> {{ saving ? 'Enregistrement…' : 'Enregistrer' }}
            </button>
            <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" :disabled="saving" @click="cancelEdit">
              Annuler
            </button>
          </div>
        </form>
      </li>
    </ul>

    <ImageCropperModal
        v-model="showCropper"
        :image-src="cropSrc"
        :aspect-ratio="IMAGES[cropField].ratio"
        :output-size="IMAGES[cropField].width"
        :output-height="IMAGES[cropField].height"
        :quality="0.85"
        @cropped="onCropped"
    />

    <BModal v-model="showConfirm" title="Supprimer la fiche" no-footer class="arcade-modal">
      <p class="text-center">
        Supprimer la fiche de <strong>{{ confirmTarget?.name }}</strong>
        ({{ isUniverse ? 'description et images' : 'présentation et image' }}) ?
        {{ isUniverse ? "L'univers lui-même et ses personnages ne sont pas touchés." : "Le cosmos lui-même n'est pas touché." }}
      </p>
      <div class="text-center mt-3 confirm-actions">
        <button type="button" class="cabinet-btn cabinet-btn--danger cabinet-btn--sm" :disabled="deleting" @click="confirmDelete">
          <i class="fa-solid fa-trash"></i> Supprimer
        </button>
        <button type="button" class="cabinet-btn cabinet-btn--ghost cabinet-btn--sm" @click="confirmTarget = null">
          Annuler
        </button>
      </div>
    </BModal>
  </BContainer>
</template>

<style scoped>
.admin-universes {
  max-width: 900px;
  color: var(--arcade-beige);
}

.page-title {
  font-family: 'Press Start 2P', cursive;
  font-size: 1rem;
  margin-bottom: 0.5rem;
}

.page-subtitle {
  color: var(--arcade-taupe);
  margin-bottom: 1rem;
}

.kind-toggle {
  display: flex;
  gap: 0.4rem;
  margin-bottom: 0.75rem;
}

.kind-toggle__btn {
  flex: 1 1 0;
  min-height: 44px;
  border: 2px solid var(--arcade-blue-grey);
  border-radius: 10px;
  background: transparent;
  color: var(--arcade-beige);
  font-weight: 700;
  cursor: pointer;
}

.kind-toggle__btn.is-active {
  background: var(--arcade-blue-grey);
  border-color: var(--arcade-gold);
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.toolbar .cabinet-btn {
  margin: 0;
}

.toolbar .cosmos-filter {
  flex: 1 1 180px;
  min-height: 44px;
}

.cosmos-filter option {
  background: var(--arcade-dark-2);
}

.muted {
  color: var(--arcade-taupe);
  font-weight: 400;
}

.alert-line {
  border-radius: 8px;
  padding: 0.5rem 0.75rem;
  font-weight: 700;
}
.alert-line--error { background: var(--arcade-danger-dark); color: #fff; }
.alert-line--success { background: var(--arcade-success-dark); color: #fff; }

.universe-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.universe-item {
  text-align: left;
  background: var(--arcade-dark-2);
  border: 2px solid var(--arcade-blue-grey-dark);
  border-radius: 12px;
  padding: 0.6rem;
}

.universe-item.is-editing {
  border-color: var(--arcade-blue-grey);
}

.universe-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
}

.universe-thumb {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 80px;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border-radius: 6px;
  background: linear-gradient(135deg, var(--arcade-blue-grey), var(--arcade-blue-grey-dark));
  color: rgba(245, 245, 220, 0.55);
}

.universe-thumb img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.universe-thumb--round {
  width: 48px;
  aspect-ratio: 1;
  border-radius: 50%;
}

.universe-thumb--round img {
  object-fit: cover;
}

.universe-thumb--large {
  width: 72px;
}

.icon-field {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.icon-field__drop {
  flex: 1 1 0;
  min-width: 0;
}

.universe-info {
  flex: 1 1 120px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.universe-name {
  font-weight: 700;
  overflow-wrap: anywhere;
}

.universe-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.tag {
  padding: 0 0.45rem;
  border-radius: 999px;
  border: 1px solid currentColor;
  font-size: 0.72rem;
  font-weight: 700;
}
.tag--on { color: var(--arcade-success, #66bb6a); }
.tag--off { color: var(--arcade-taupe); }

.universe-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-left: auto;
}

.universe-actions .cabinet-btn {
  margin: 0;
}

.icon-btn {
  width: 44px;
  height: 44px;
  border: 2px solid var(--arcade-blue-grey);
  border-radius: 8px;
  background: transparent;
  color: var(--arcade-beige);
  cursor: pointer;
}

.icon-btn--danger {
  color: #ef9a9a;
}

.sheet-form {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin-top: 0.75rem;
  padding-top: 0.75rem;
  border-top: 2px dashed var(--arcade-blue-grey-dark);
}

.field-label {
  font-weight: 700;
  font-size: 0.9rem;
  margin-top: 0.4rem;
}

.input {
  width: 100%;
  min-width: 0;
  background: rgba(0, 0, 0, 0.3);
  border: 2px solid var(--arcade-blue-grey);
  border-radius: 8px;
  color: var(--arcade-beige);
  padding: 0.4rem 0.6rem;
  /* 16px : évite le zoom automatique d'iOS sur le champ. */
  font-size: 1rem;
}

.textarea {
  resize: vertical;
  line-height: 1.4;
}

.counter {
  font-size: 0.75rem;
  color: var(--arcade-taupe);
  text-align: right;
}
.counter.is-bad { color: #ef9a9a; }

.remove-image {
  align-self: flex-start;
  margin: 0;
}

.preview {
  max-width: 420px;
}

.form-actions,
.confirm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.6rem;
}

.confirm-actions {
  justify-content: center;
}

.form-actions .cabinet-btn,
.confirm-actions .cabinet-btn {
  margin: 0;
}
</style>
