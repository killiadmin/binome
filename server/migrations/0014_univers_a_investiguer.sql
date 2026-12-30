-- « Univers à investiguer » (2026-12-30) : pendant la partie, les joueurs voient les
-- univers que le tirage pouvait donner (ceux du cosmos ayant au moins un binôme
-- jouable), qu'ils aient été distribués ou non. Tout le monde cherche au même endroit.
--
-- universes.description       présentation de l'univers (NULL = pas encore rédigée).
-- universes.sheet_updated_at  dernière modification de la fiche : version des URL d'images.
-- universes.icon              image carrée, montrée en rond pendant la partie (data URI),
--                             servie par GET /api/universe-icons/{id}?v=…
-- universes.image             bannière 16/9 de la fiche (data URI, comme cosmos.image),
--                             servie par GET /api/universe-images/{id}?v=…
-- rooms.show_universes        option de l'hôte, active par défaut.
-- games.universe_ids          univers tirables, figés au tirage (liste JSON d'ids) : un
--                             binôme (dés)activé par l'admin en cours de partie ne la
--                             change pas. NULL pour les parties antérieures : rien d'affiché.

ALTER TABLE universes ADD COLUMN description TEXT;
ALTER TABLE universes ADD COLUMN sheet_updated_at TEXT;
ALTER TABLE universes ADD COLUMN icon TEXT;
ALTER TABLE universes ADD COLUMN image TEXT;

ALTER TABLE rooms ADD COLUMN show_universes INTEGER NOT NULL DEFAULT 1;

ALTER TABLE games ADD COLUMN universe_ids TEXT;
