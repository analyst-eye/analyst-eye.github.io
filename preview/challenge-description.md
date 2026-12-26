# MapRoulette Challenge Description (Preview for AJ)

## Challenge Name
Gulf Coast Aerial Check — Analyst Eye

## Short Description
Verify OpenStreetMap features in Louisiana, Mississippi, and Alabama flagged by Analyst Eye players against USDA NAIP aerial imagery.

## Full Instructions for Mappers
Analyst Eye players compare mapped OpenStreetMap features (piers, swimming pools, water towers, roundabouts, boat ramps, tennis courts, and sports fields) against public USDA NAIP aerial photos. Each task in this challenge was added only after at least 7 calibrated reviewers reached 80%+ agreement that the mapped feature does not match the aerial photo.

### What to check
1. Open the highlighted OSM element (`@id`) in iD or JOSM and inspect the task properties (`ae_claim`, `ae_naip_date`, `ae_yes`, `ae_no`, `ae_unsure`).
2. Compare the OSM geometry and tags against the most recent high-resolution aerial imagery available in your editor (e.g., Esri World Imagery, Bing, or USDA NAIP).
3. **Important — imagery age:** NAIP flights are captured every 2–3 years. A feature may have been built, demolished, or renovated *after* the `ae_naip_date` shown on the task. Always prefer the newest imagery or local knowledge.

### How to resolve
- **If the feature is gone or mis-tagged:** Update the tags or remove the nonexistent feature as appropriate, then mark the task **Fixed**.
- **If the map is already accurate** (for example, the feature is obscured by trees in NAIP or was built after the NAIP flight date): Leave OSM unchanged and mark the task **Not an Issue**.
- **If imagery is too unclear to tell:** Mark the task **Can't Complete**.

## Source & Transparency
- **Source:** [Analyst Eye Swipe](https://analyst-eye.github.io/swipe-about.html)
- **Imagery used by reviewers:** USDA NAIP via USGS The National Map (public domain).
- **Edits policy:** No automated OSM edits and no automated OSM Notes. Every edit is reviewed and made by a human OpenStreetMap mapper.
- **Feedback / issues:** [github.com/analyst-eye/analyst-eye.github.io/issues](https://github.com/analyst-eye/analyst-eye.github.io/issues)
