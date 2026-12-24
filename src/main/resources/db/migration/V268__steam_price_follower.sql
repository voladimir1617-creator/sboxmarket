-- Live Steam price follower.
--
-- items.steam_price keeps its meaning (the ONE Steam reference price the site
-- compares against). What Steam actually answered is now stored beside it, with
-- the time it was fetched. Existing steam_price values get no timestamp on
-- purpose: nobody can say when, or whether, Steam quoted them, so they read as
-- out of date until the follower fetches a real quote. Nothing is deleted.
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_lowest     NUMERIC(19,2);
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_median     NUMERIC(19,2);
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_volume     INTEGER;
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_updated_at BIGINT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_checked_at BIGINT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_status     VARCHAR(16);
ALTER TABLE items ADD COLUMN IF NOT EXISTS steam_misses     INTEGER;

-- One row per item per UTC day, kept apart from price_history (SkinBox sales).
CREATE TABLE IF NOT EXISTS steam_price_history (
    id           BIGSERIAL PRIMARY KEY,
    item_id      BIGINT  NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    utc_day      BIGINT  NOT NULL,
    reference    NUMERIC(19,2),
    lowest       NUMERIC(19,2),
    median       NUMERIC(19,2),
    volume       INTEGER,
    recorded_at  BIGINT  NOT NULL,
    CONSTRAINT uq_steam_price_history_item_day UNIQUE (item_id, utc_day)
);

-- Single row (id = 1): how long Steam asked us to stay away. Persisted so a
-- restart during a rate limit does not go straight back and ask again.
CREATE TABLE IF NOT EXISTS steam_sync_state (
    id                  BIGINT PRIMARY KEY,
    blocked_until       BIGINT  NOT NULL DEFAULT 0,
    consecutive_blocks  INTEGER NOT NULL DEFAULT 0,
    updated_at          BIGINT  NOT NULL DEFAULT 0
);
