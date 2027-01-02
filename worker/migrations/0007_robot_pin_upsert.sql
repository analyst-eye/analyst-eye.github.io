-- Robot pins: one row per miss, plus retract. Proprietary Analyst Eye data; never OSM or MapRoulette.
-- Live robot_labels row count checked read-only before writing this: 2 rows, 0 duplicate miss groups.
-- Do not rewrite older rows whose feature_type defaulted to building while label holds a legacy choice.

ALTER TABLE robot_labels ADD COLUMN retracted INTEGER NOT NULL DEFAULT 0;

-- Keep the newest miss when the same client stored the same spot more than once.
DELETE FROM robot_labels
WHERE kind = 'miss'
  AND id NOT IN (
    SELECT MAX(id) FROM robot_labels WHERE kind = 'miss'
    GROUP BY client_hash, day, tile_id, px, py
  );

-- A picked non-legacy type was stored with label building. Correct only those rows.
UPDATE robot_labels
SET label = 'other'
WHERE kind = 'miss'
  AND label = 'building'
  AND feature_type NOT IN ('building', 'water', 'road', 'tower', 'other');

DROP INDEX IF EXISTS uq_robot_miss;

CREATE UNIQUE INDEX IF NOT EXISTS uq_robot_miss_spot
  ON robot_labels (client_hash, day, tile_id, px, py) WHERE kind = 'miss';
