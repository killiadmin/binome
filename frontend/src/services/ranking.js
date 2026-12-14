// Rangs et points de l'écran de fin (audit QA-19, O9).

const MEDALS = { 1: '🥇', 2: '🥈', 3: '🥉' }

/**
 * Rang de chaque ligne : 1 + le nombre de scores strictement supérieurs. Les ex
 * æquo partagent leur rang et le suivant saute d'autant (1, 2, 2, 4), comme le
 * classement de l'historique. Ne suppose pas les lignes triées.
 */
export function sharedRanks(rows, score = (row) => row.score) {
    return rows.map((row) => 1 + rows.filter((other) => score(other) > score(row)).length)
}

/** 🥇 🥈 🥉 pour les trois premiers rangs, puis « #4 »… */
export function rankLabel(rank) {
    return MEDALS[rank] ?? `#${rank}`
}

/** « 0 pt », « 1 pt », « 3 pts ». */
export function pointsLabel(score) {
    return `${score} pt${Math.abs(score) > 1 ? 's' : ''}`
}
