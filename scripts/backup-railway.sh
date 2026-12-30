#!/usr/bin/env bash
# Sauvegarde de la base Railway sur le Mac (checklist point 4).
#
#   scripts/backup-railway.sh              # une sauvegarde maintenant
#   scripts/backup-railway.sh install      # tâche launchd : un essai (`auto`) toutes les 30 min
#   scripts/backup-railway.sh auto         # sauvegarde seulement si la dernière a plus de 20 h
#   scripts/backup-railway.sh uninstall
#   scripts/backup-railway.sh status       # dernière réussite, dernières lignes du journal
#
# Déroulé : sur Railway, `binome backup` (VACUUM INTO, à chaud) dans /data, `binome check`
# de la copie et empreinte SHA-256 ; rapatriement par `railway ssh`, contrôle de l'empreinte,
# effacement de la copie distante ; gzip dans backups/railway/ :
#   quotidiennes/   binome-railway-AAAAMMJJ-HHMMSS.sqlite.gz   (7 gardées)
#   hebdomadaires/  binome-railway-AAAA-Wss.sqlite.gz          (4, première de la semaine)
#   mensuelles/     binome-railway-AAAA-MM.sqlite.gz           (6, première du mois)
# Tâche automatique (`auto`) : Mac en veille, macOS la lance pendant de brefs réveils écran
# éteint, trousseau verrouillé et copie coupée au bout de quelques secondes. Session verrouillée →
# elle attend donc l'essai suivant ; la copie se fait quand le Mac est vraiment utilisé.
# Échec → journal ; notification macOS tout de suite à la main, et pour la tâche automatique
# après 48 h sans réussite, une fois par jour au plus (le jeton `railway login` peut expirer).
# `railway ssh` exige la clé ~/.ssh/id_ed25519 dans l'agent SSH, vidé à chaque redémarrage :
# le script la recharge depuis le trousseau, où il faut l'avoir mise une fois avec
# `ssh-add --apple-use-keychain ~/.ssh/id_ed25519` (demande la passphrase).
#
# Variables : BINOME_BACKUP_DIR (défaut backups/railway du dépôt), BINOME_BACKUP_MIRROR
# (copie hors du dossier, ex. iCloud Drive ; même rétention). Restauration : procédure
# « Envoyer une base vers Railway » de docs/rust-migration/06-deploiement.md.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dest="${BINOME_BACKUP_DIR:-$root/backups/railway}"
mirror="${BINOME_BACKUP_MIRROR:-}"
label="com.binome.backup-railway"
plist="$HOME/Library/LaunchAgents/$label.plist"
# launchd fournit un PATH minimal
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

log() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }
notify() {
  osascript -e 'on run argv' \
    -e 'display notification (item 1 of argv) with title "Binome : sauvegarde Railway"' \
    -e 'end run' "$1" >/dev/null 2>&1 || true
}
auto=""          # 1 = lancée par launchd
fresh_hours=20   # auto : rien à faire si la dernière réussite est plus récente
alert_hours=48   # auto : notification au-delà

# Heures écoulées depuis la date écrite dans le fichier $1 (99999 si absent ou illisible).
hours_since() {
  local at
  at=$(date -j -f '%F %T' "$(cat "$1" 2>/dev/null)" +%s 2>/dev/null) || { echo 99999; return 0; }
  echo $((($(date +%s) - at) / 3600))
}
alert_if_stale() {
  [[ $(hours_since "$dest/derniere-reussite") -ge $alert_hours ]] || return 0
  [[ $(hours_since "$dest/.derniere-alerte") -ge 24 ]] || return 0
  date '+%F %T' >"$dest/.derniere-alerte"
  notify "Aucune sauvegarde réussie depuis plus de $alert_hours h : $1"
}
fail() {
  log "ÉCHEC : $*"
  if [[ -n "$auto" ]]; then alert_if_stale "$*"; else notify "Échec : $*"; fi
  exit 1
}
# Pas un échec : la tâche repasse dans 30 min (une seule ligne de journal par série de reports).
postpone() {
  tail -n 1 "$dest/sauvegarde.log" 2>/dev/null | grep -q "reportée" || log "reportée : $*"
  alert_if_stale "$*"
  exit 0
}
session_locked() {
  local state
  state=$(ioreg -n Root -d1 2>/dev/null) || return 1
  [[ "$state" == *'"IOConsoleLocked" = Yes'* || "$state" == *'"CGSSessionScreenIsLocked"=Yes'* ]]
}

# Garde les $2 fichiers les plus récents du dossier $1 (noms horodatés, tri lexical).
prune() {
  local dir="$1" keep="$2" f
  [[ -d "$dir" ]] || return 0
  # shellcheck disable=SC2012
  ls -1 "$dir" | { grep -E '^binome-railway-.*\.sqlite\.gz$' || true; } | sort -r | tail -n +"$((keep + 1))" | while read -r f; do
    rm -f "$dir/$f" && log "rotation : $dir/$f supprimée"
  done
}

backup() {
  command -v railway >/dev/null || fail "CLI railway introuvable"
  cd "$root" # le projet Railway est lié à ce dossier
  local stamp out sum local_sum attempt key_err
  stamp=$(date +%Y%m%d-%H%M%S)
  # globales : relues par le trap après la sortie de la fonction
  remote="/data/sauvegarde-$stamp.sqlite"
  mkdir -p "$dest"/{quotidiennes,hebdomadaires,mensuelles}
  tmp="$dest/.en-cours-$stamp.sqlite"
  err="$dest/.erreur-railway"

  # 0. `railway ssh` s'identifie par la clé SSH via l'agent, vidé à chaque redémarrage :
  #    on la recharge depuis le trousseau macOS (passphrase enregistrée une fois par
  #    `ssh-add --apple-use-keychain ~/.ssh/id_ed25519`). Trousseau verrouillé : ssh-add échoue
  #    sans rien afficher, à ne pas confondre avec une clé absente.
  if ! /usr/bin/ssh-add -l >/dev/null 2>&1; then
    key_err=$(/usr/bin/ssh-add --apple-load-keychain -q </dev/null 2>&1 | tail -n 1 | cut -c1-200) || true
    if ! /usr/bin/ssh-add -l >/dev/null 2>&1; then
      [[ "$key_err" != *"No identity found"* ]] \
        || fail "clé SSH absente du trousseau (une fois : ssh-add --apple-use-keychain ~/.ssh/id_ed25519)"
      key_err="clé SSH illisible dans le trousseau (${key_err:-trousseau verrouillé ?})"
      [[ -z "$auto" ]] || postpone "$key_err"
      fail "$key_err"
    fi
  fi

  # Pas de mise en veille par inactivité pendant la copie (capot fermé : macOS dort quand même)
  caffeinate -i -s -w $$ </dev/null >/dev/null 2>&1 &
  trap 'rm -f "$tmp" "$err"; railway ssh -- sh -c "rm -f $remote $remote-*" </dev/null >/dev/null 2>&1 || true' EXIT

  # 1. Copie cohérente et vérifiée côté Railway (3 essais : le réseau tarde parfois au réveil)
  for attempt in 1 2 3; do
    if out=$(railway ssh -- sh -c "binome backup $remote >/dev/null && BINOME_DATABASE=$remote binome check && sha256sum $remote" </dev/null 2>"$err"); then
      break
    fi
    out=""
    log "essai $attempt échoué : $(tail -n 1 "$err" 2>/dev/null | cut -c1-200)"
    [[ $attempt -lt 3 ]] && { log "nouvel essai dans 60 s"; sleep 60; }
  done
  [[ -n "$out" ]] || fail "copie ou contrôle impossible sur Railway (réseau, railway login, clé SSH ?)"
  sum=$(printf '%s\n' "$out" | grep -Eo '^[0-9a-f]{64}' | head -1 || true)
  [[ -n "$sum" ]] || fail "empreinte distante absente"

  # 2. Rapatriement puis effacement de la copie distante
  railway ssh -- sh -c "cat $remote && rm -f $remote $remote-*" </dev/null >"$tmp" 2>"$err" \
    || fail "rapatriement impossible : $(tail -n 1 "$err" 2>/dev/null | cut -c1-200)"
  rm -f "$err"
  local_sum=$(shasum -a 256 "$tmp" | cut -d' ' -f1)
  [[ "$local_sum" == "$sum" ]] || fail "empreinte différente après transfert"

  # 3. Compression et rangement
  local name="binome-railway-$stamp.sqlite.gz" week month
  gzip -9 -c "$tmp" >"$dest/quotidiennes/.$name" && mv "$dest/quotidiennes/.$name" "$dest/quotidiennes/$name"
  rm -f "$tmp"
  week="$dest/hebdomadaires/binome-railway-$(date +%G-W%V).sqlite.gz"
  month="$dest/mensuelles/binome-railway-$(date +%Y-%m).sqlite.gz"
  [[ -e "$week" ]] || cp "$dest/quotidiennes/$name" "$week"
  [[ -e "$month" ]] || cp "$dest/quotidiennes/$name" "$month"
  prune "$dest/quotidiennes" 7
  prune "$dest/hebdomadaires" 4
  prune "$dest/mensuelles" 6

  # 4. Copie hors du dossier (facultative), même rétention
  if [[ -n "$mirror" ]]; then
    mkdir -p "$mirror" && rsync -a --exclude '.*' --exclude '*.log' "$dest/" "$mirror/" || fail "copie vers $mirror impossible"
    prune "$mirror/quotidiennes" 7
    prune "$mirror/hebdomadaires" 4
    prune "$mirror/mensuelles" 6
  fi

  trap - EXIT # copie distante déjà effacée
  date '+%F %T' >"$dest/derniere-reussite"
  log "OK : $name ($(du -h "$dest/quotidiennes/$name" | cut -f1)) ; $(printf '%s\n' "$out" | grep -E '^(players|games) ' | tr -s ' ' | paste -sd ';' - || true)"
}

# Lancée par launchd toutes les 30 min : au plus une sauvegarde par tranche de 20 h.
auto_backup() {
  auto=1
  mkdir -p "$dest"
  [[ $(hours_since "$dest/derniere-reussite") -ge $fresh_hours ]] || exit 0
  ! session_locked || postpone "session verrouillée ou Mac en veille"
  backup
}

install() {
  local mirror_xml=""
  [[ -z "${1:-}" ]] || { echo "Plus d'heure fixe : la tâche passe toutes les 30 min (install sans argument)" >&2; exit 2; }
  mkdir -p "$dest" "$(dirname "$plist")"
  [[ -n "$mirror" ]] && mirror_xml="<key>EnvironmentVariables</key><dict><key>BINOME_BACKUP_MIRROR</key><string>$mirror</string></dict>"
  cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$root/scripts/backup-railway.sh</string><string>auto</string></array>
  <key>WorkingDirectory</key><string>$root</string>
  <!-- Mac en veille à l'heure dite : lancée au réveil (StartInterval, lui, sauterait l'essai) -->
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Minute</key><integer>0</integer></dict>
    <dict><key>Minute</key><integer>30</integer></dict>
  </array>
  <key>StandardOutPath</key><string>$dest/sauvegarde.log</string>
  <key>StandardErrorPath</key><string>$dest/sauvegarde.log</string>
  $mirror_xml
</dict>
</plist>
EOF
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "Tâche installée : un essai toutes les 30 min, une sauvegarde par jour ($plist)"
  echo "Journal : $dest/sauvegarde.log"
}

uninstall() {
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  rm -f "$plist"
  echo "Tâche retirée (les sauvegardes restent dans $dest)"
}

status() {
  echo "Dernière réussite : $(cat "$dest/derniere-reussite" 2>/dev/null || echo jamais)"
  launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 && echo "Tâche launchd : installée" || echo "Tâche launchd : absente"
  tail -n 5 "$dest/sauvegarde.log" 2>/dev/null || true
}

case "${1:-}" in
  "") backup ;;
  auto) auto_backup ;;
  install) install "${2:-}" ;;
  uninstall) uninstall ;;
  status) status ;;
  *) echo "usage: $0 [auto | install | uninstall | status]" >&2; exit 2 ;;
esac
