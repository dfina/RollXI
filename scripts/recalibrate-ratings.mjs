#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const DATA = path.resolve("public/data");
const MODEL = "career-tier-v4";
const checkOnly = process.argv.includes("--check");
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const sd = (values) => {
  const centre = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - centre) ** 2)));
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const normalise = (value) => String(value ?? "").normalize("NFD").replace(/\p{M}/gu, "")
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const FINALIST_BANDS = {
  EC: { W: [83, 86], RU: [82, 85] },
  UCL: { W: [83, 86], RU: [82, 85] },
  UEFA: { W: [79, 82], RU: [78, 81] },
  UEL: { W: [79, 82], RU: [78, 81] },
  CWC: { W: [79, 82], RU: [78, 81] },
  CONFL: { W: [75, 77], RU: [75, 77] }
};

// Typical v3 roster levels differed by edition and era. Centre each
// competition's legacy scale before mapping it into the common tier bands.
const LEGACY_CENTRE = { EC: 76, UCL: 80, UEFA: 79, UEL: 77, CWC: 80, CONFL: 79 };

function finalistTier(squad) {
  return (squad.achievements ?? [])
    .filter((entry) => entry.season === squad.season)
    .map(({ comp, stage }) => ({ band: FINALIST_BANDS[comp]?.[stage], centre: LEGACY_CENTRE[comp] }))
    .filter(({ band }) => band)
    .sort((a, b) => b.band[0] - a.band[0] || b.band[1] - a.band[1])[0];
}

function identity(player) {
  return [player.n, player.nat, player.p].map(normalise).join("|");
}

async function loadAll() {
  const index = JSON.parse(await readFile(path.join(DATA, "index.json"), "utf8"));
  const shards = [];
  for (const item of index.shards) {
    const file = path.join(DATA, item.file);
    const json = JSON.parse(await readFile(file, "utf8"));
    shards.push({ file, json });
  }
  return shards;
}

function buildCareerIndex(rosters) {
  const index = new Map();
  for (const roster of rosters) {
    for (const [i, player] of roster.squad.players.entries()) {
      if (!player.nat) continue;
      const key = identity(player);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ roster, rating: roster.base[i] + roster.tierShift });
    }
  }
  return index;
}

function careerAdjustment(player, roster, index, seasonRating) {
  if (!player.nat) return 0;
  let weighted = 0;
  let totalWeight = 0;
  for (const entry of index.get(identity(player)) ?? []) {
    const gap = Math.abs(entry.roster.year - roster.year);
    if (entry.roster === roster || gap > 6) continue;
    const weight = 1 / (1 + gap);
    weighted += entry.rating * weight;
    totalWeight += weight;
  }
  if (!totalWeight) return 0;
  return clamp(0.30 * (weighted / totalWeight - seasonRating), -3, 3);
}

function calibratedRatings(roster, index) {
  const season = roster.base.map((rating) => rating + roster.tierShift);
  const career = roster.squad.players.map((player, i) => careerAdjustment(player, roster, index, season[i]));
  // Reduce the career weight if a sparse set of matches would flatten the roster.
  for (const weight of [1, 0.5, 0]) {
    const blended = season.map((rating, i) => rating + weight * career[i]);
    const centre = mean(blended);
    const shift = roster.band ? clamp(centre, roster.band[0] + 0.55, roster.band[1] - 0.55) - centre : 0;
    const ratings = blended.map((rating) => Math.round(clamp(rating + shift, 62, 97)));
    const adjusted = { players: ratings.map((r) => ({ r })) };
    if (!ratingIssues(adjusted).length && inBand(ratings, roster.band)) return ratings;
  }
  throw new Error(`Could not calibrate ${roster.squad.club} ${roster.squad.season} within the rating gates`);
}

function inBand(ratings, band) {
  const average = mean(ratings);
  return !band || (average >= band[0] && average <= band[1]);
}

function ratingIssues(squad) {
  const ratings = (squad.players || []).map((p) => Number(p.r)).filter(Number.isFinite);
  if (ratings.length < 12) return [];
  const m = mean(ratings), lo = Math.min(...ratings), hi = Math.max(...ratings), sigma = sd(ratings);
  const issues = [];
  if (hi - lo < 6) issues.push(`range ${lo}-${hi}`);
  if (sigma < 2) issues.push(`SD ${sigma.toFixed(2)}`);
  if (new Set(ratings).size < 5) issues.push(`only ${new Set(ratings).size} distinct ratings`);
  const mode = Math.max(...[...new Map(ratings.map((r) => [r, ratings.filter((x) => x === r).length])).values()]);
  if (mode / ratings.length > 0.40) issues.push(`${mode}/${ratings.length} players share one rating`);
  if (m < 75 && lo >= 70) issues.push(`mean ${m.toFixed(2)} with no sub-70 player`);
  return issues;
}

async function main() {
  const shards = await loadAll();
  const rosters = shards.flatMap(({ json }) => json.squads.filter(({ players }) => players?.length).map((squad) => {
    const base = squad.players.map((player) => player.rBase ?? player.r);
    const tier = finalistTier(squad);
    const band = tier?.band;
    const centre = mean(base);
    // Keep room for rounding while retaining differences among finalist squads.
    const target = band
      ? mean(band) + ((band[1] - band[0]) / 2 - 0.55) * Math.tanh((centre - tier.centre) / 2)
      : centre;
    const tierShift = target - centre;
    return { squad, base, band, tierShift, year: Number(squad.season.slice(0, 4)) };
  }));
  const index = buildCareerIndex(rosters);
  const issues = [];
  for (const roster of rosters) {
    const { squad, base } = roster;
    const ratings = calibratedRatings(roster, index);
    if (checkOnly && squad.players.some((player, i) => player.r !== ratings[i] || player.rBase == null)) {
      issues.push(`${squad.club} ${squad.season}`);
    }
    if (!checkOnly) squad.players.forEach((player, i) => {
      player.r = ratings[i];
      player.rBase = base[i];
    });
  }
  if (issues.length) throw new Error(`Run npm run ratings:recalibrate for stale ratings:\n${issues.join("\n")}`);
  if (!checkOnly) {
    for (const { file, json } of shards) {
      json.meta.ratingModel = MODEL;
      const contents = JSON.stringify(json, null, 2) + "\n";
      if (contents !== await readFile(file, "utf8")) await writeFile(file, contents);
    }
  }
  console.log(`${MODEL}: ${rosters.length} playable rosters ${checkOnly ? "verified" : "calibrated"}.`);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
