-- Une ligne de score par joueur et par partie (2026-12-13, audit QA-03).
-- Une réponse ou une confirmation acceptée après la fin pouvait terminer une
-- partie une seconde fois : seconde série de game_stats, comptée deux fois au
-- classement. La fin est désormais unique (play::end_game) ; l'index en fait
-- une garantie de la base.
--
-- Doublons éventuels : on garde la première ligne (celle de la vraie fin).
-- Le regroupement suit la collation de la colonne (BINOME_CI), comme l'index.

DELETE FROM game_stats
 WHERE id NOT IN (SELECT MIN(id) FROM game_stats GROUP BY game_id, player_pseudo);

CREATE UNIQUE INDEX game_stats_game_player ON game_stats (game_id, player_pseudo);
