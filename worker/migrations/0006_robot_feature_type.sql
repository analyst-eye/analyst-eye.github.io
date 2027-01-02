-- Robot-missed feature type. Proprietary Analyst Eye data; never OSM or MapRoulette.
-- Old rows stay valid: feature_type defaults to building.
ALTER TABLE robot_labels ADD COLUMN feature_type TEXT NOT NULL DEFAULT 'building';
