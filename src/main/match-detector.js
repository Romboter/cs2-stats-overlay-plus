// Player/team detection for competitive GSI matches.
//
// CS2 never sends opponents in the `player`/`previously.player` GSI blocks
// (the only per-player blocks GSI emits in competitive — `allplayers` is
// absent entirely in ranked/premier). As the local client spectates/replays
// kills during a live match, those blocks rotate through every LOCAL TEAM
// member's steamid (confirmed empirically: across a full match, the distinct
// steamids seen there were exactly the 5 local-team members, never an
// opponent) — so collecting them tells us our own team, including any
// randomly-matched (non-friend) teammate.
//
// Opponents never show up there, so we still need Steam's coplay data
// (`getRecentPlayers`/`getLobbyTeams`) for those. Two wrinkles:
//   - Coplay only tracks STRANGERS — players you aren't already friends
//     with. Premade teammates who are already Steam friends never appear in
//     it at all (this previously made the old "wait for an exact 9-stranger
//     coplayTime cluster" approach fail any time you partied with friends:
//     the only strangers in the match were the random teammate + all 5
//     opponents, which is never 9).
//   - Steam re-stamps each stranger's coplayTime independently and the
//     values drift apart within seconds of each other (observed: a single
//     player's stamp changed 3 times within a minute), so waiting for them
//     to land on one identical timestamp rarely works either.
// Instead: once the local team is fully known (5/5, via lobby seed + GSI
// rotation above), ANY stranger seen in a coplay snapshot with a coplayTime
// at or after match detection is unambiguously an opponent — CS2 is a fixed
// 5v5, so nobody else can be on the other side of the GSI-visible match.
//
// Only meaningful for competitive mode — casual/community modes keep using
// the allplayers-based path in gsi-server.js, which already sees everyone
// there.
//
// Every function here is pure: it takes a match-candidate object (created by
// createMatchCandidate) and mutates it in place. No module-level state.

const crypto = require('crypto');

// GSI map.mode for Premier reports as "competitive" too, so this gate covers both.
function isCompetitiveMatchGsi(data) {
  return (
    data?.provider?.appid === 730 &&
    !!data?.provider?.steamid &&
    data?.map?.mode === 'competitive' &&
    !!data?.map?.name &&
    ['warmup', 'live', 'intermission'].includes(data?.map?.phase)
  );
}

// `knownTeammateIds` — steamids of the local lobby/party at match start
// (from getLobbyTeams()), excluding ourselves. Seeds the local team
// immediately for partied matches instead of waiting on GSI rotation.
function createMatchCandidate({ mySteamId64, map, mode, detectedAtIso, knownTeammateIds }) {
  const localTeamSteamIds = new Set([mySteamId64, ...(knownTeammateIds || [])]);
  const teammateSources = new Map((knownTeammateIds || []).map(id => [id, 'lobby']));
  return {
    id: crypto.randomUUID(),
    appid: 730,
    map: map ?? null,
    mode: mode ?? null,
    mySteamId64,
    myName: null,
    detectedAtIso: detectedAtIso ?? new Date().toISOString(),
    localTeamSteamIds,
    teammateSources,
    teammateNames: new Map(),
    opponentSteamIds: new Set(),
    opponentNames: new Map(),
    lifecycle: {
      started: true,
      gameover: false,
      closed: false,
      gameoverAtIso: null,
      closedAtIso: null,
      closeReason: null,
    },
    finalScore: null,
    evidence: {
      teamCompleteAtIso: null,
      gsiGameoverSeen: false,
    },
    confidence: 'pending',
  };
}

function isLocalTeamComplete(match) {
  return match.localTeamSteamIds.size === 5;
}

function isOpponentSetComplete(match) {
  return match.opponentSteamIds.size === 5;
}

function knownIds(match) {
  return new Set([...match.localTeamSteamIds, ...match.opponentSteamIds]);
}

function recomputeConfidence(match) {
  if (match.lifecycle.gameover) {
    match.confidence = 'ended';
  } else if (isLocalTeamComplete(match) && isOpponentSetComplete(match)) {
    match.confidence = 'team_classified';
  } else if (isLocalTeamComplete(match)) {
    match.confidence = 'team_known';
  } else {
    match.confidence = 'pending';
  }
}

// Returns true the moment the map disappears after gameover — the caller's
// cue to persist the match record. Returns false every other tick.
function handleGsiLifecycle(match, { map, round }, tsIso) {
  if (map?.phase === 'gameover') {
    const wasGameover = match.lifecycle.gameover;
    match.lifecycle.gameover = true;
    if (!wasGameover) match.lifecycle.gameoverAtIso = tsIso;
    match.evidence.gsiGameoverSeen = true;
    match.finalScore = {
      ct: map.team_ct?.score ?? null,
      t: map.team_t?.score ?? null,
      winTeam: round?.win_team ?? null,
    };
    recomputeConfidence(match);
    return false;
  }

  if (!map && match.lifecycle.gameover && !match.lifecycle.closed) {
    match.lifecycle.closed = true;
    match.lifecycle.closedAtIso = tsIso;
    match.lifecycle.closeReason = 'gsi_map_removed_after_gameover';
    return true;
  }

  return false;
}

function groupRecentPlayersByCoplayTime(players, mySteamId64) {
  const groups = new Map();
  for (const p of players || []) {
    if (!p?.steamId) continue;
    if (p.steamId === mySteamId64) continue;
    if (!p.coplayTime) continue;
    const key = String(p.coplayTime);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return groups;
}

function findNewestExactNineRecentGroup(players, mySteamId64) {
  const groups = groupRecentPlayersByCoplayTime(players, mySteamId64);
  const candidates = [...groups.entries()]
    .map(([coplayTime, group]) => ({ coplayTime: Number(coplayTime), players: group, count: group.length }))
    .filter(x => x.count === 9)
    .sort((a, b) => b.coplayTime - a.coplayTime);
  return candidates[0] ?? null;
}

function addTeammate(match, steamId64, source, tsIso) {
  if (match.localTeamSteamIds.has(steamId64)) return;
  if (isLocalTeamComplete(match)) return;
  match.localTeamSteamIds.add(steamId64);
  match.teammateSources.set(steamId64, source);
  if (isLocalTeamComplete(match)) match.evidence.teamCompleteAtIso ??= tsIso ?? null;
  recomputeConfidence(match);
}

function applyGsiPlayer(match, gsiPlayer, tsIso) {
  if (!gsiPlayer?.steamid) return;
  const steamId64 = gsiPlayer.steamid;

  if (steamId64 === match.mySteamId64) {
    if (gsiPlayer.name) match.myName = gsiPlayer.name;
    return;
  }
  if (gsiPlayer.name) match.teammateNames.set(steamId64, gsiPlayer.name);
  addTeammate(match, steamId64, 'gsi_player_block', tsIso);
}

// Only meaningful once the local team is fully known — see file header for
// why a stranger can only be an opponent at that point.
function onRecentPlayersSnapshot(match, players, sourceIso) {
  if (!isLocalTeamComplete(match)) return;
  if (isOpponentSetComplete(match)) return;

  const detectedAtMs = new Date(match.detectedAtIso).getTime();
  for (const p of players || []) {
    if (!p?.steamId || !p.coplayTime) continue;
    if (match.localTeamSteamIds.has(p.steamId)) continue;
    if (match.opponentSteamIds.has(p.steamId)) continue;
    const coplayMs = p.coplayTime * 1000;
    if (coplayMs < detectedAtMs - 60_000) continue; // stale coplay entry from an earlier session
    match.opponentSteamIds.add(p.steamId);
    if (p.name) match.opponentNames.set(p.steamId, p.name);
    if (isOpponentSetComplete(match)) break;
  }
  recomputeConfidence(match);
}

function getTeamRelation(match, steamId64) {
  if (!match) return null;
  if (steamId64 === match.mySteamId64) return 'self';
  if (match.localTeamSteamIds.has(steamId64)) return 'teammate';
  if (match.opponentSteamIds.has(steamId64)) return 'opponent';
  return null;
}

// Top-level combinator gsi-server.js calls once per tick. Returns true the
// single time the match transitions to closed — gsi-server.js uses that to
// fire the onMatchSaved callback exactly once.
function applyGsiTick(match, { player, previously, map, round }, tsIso) {
  if (!match || match.lifecycle.closed) return false;
  const justClosed = handleGsiLifecycle(match, { map, round }, tsIso);
  if (player) applyGsiPlayer(match, player, tsIso);
  if (previously?.player) applyGsiPlayer(match, previously.player, tsIso);
  return justClosed;
}

function buildSavedMatchRecord(match) {
  const players = [
    { steamId64: match.mySteamId64, name: match.myName, teamRelation: 'self', sources: ['gsi'] },
  ];
  for (const id of match.localTeamSteamIds) {
    if (id === match.mySteamId64) continue;
    players.push({
      steamId64: id,
      name: match.teammateNames.get(id) ?? null,
      teamRelation: 'teammate',
      sources: [match.teammateSources.get(id) ?? 'unknown'],
    });
  }
  for (const id of match.opponentSteamIds) {
    players.push({
      steamId64: id,
      name: match.opponentNames.get(id) ?? null,
      teamRelation: 'opponent',
      sources: ['coplay_stranger'],
    });
  }

  return {
    id: match.id,
    appid: match.appid,
    mode: match.mode,
    map: match.map,
    mySteamId64: match.mySteamId64,
    detectedAtIso: match.detectedAtIso,
    teamCompleteAtIso: match.evidence.teamCompleteAtIso,
    gameoverAtIso: match.lifecycle.gameoverAtIso,
    closedAtIso: match.lifecycle.closedAtIso,
    finalScore: match.finalScore,
    players,
    evidence: {
      opponentsIdentified: match.opponentSteamIds.size,
      gsiGameoverSeen: match.evidence.gsiGameoverSeen,
    },
    confidence: match.confidence,
  };
}

module.exports = {
  isCompetitiveMatchGsi,
  createMatchCandidate,
  handleGsiLifecycle,
  groupRecentPlayersByCoplayTime,
  findNewestExactNineRecentGroup,
  isLocalTeamComplete,
  isOpponentSetComplete,
  knownIds,
  onRecentPlayersSnapshot,
  applyGsiPlayer,
  getTeamRelation,
  applyGsiTick,
  buildSavedMatchRecord,
};

// ponytail: smallest runnable check for the bug this file fixes — a partied
// match (3 friends + self known up front, 1 random teammate + 5 opponents
// revealed live) must end with a fully and correctly classified roster.
// Run directly: node src/main/match-detector.js
if (require.main === module) {
  const assert = require('assert');
  const self = '1';
  const friends = ['2', '3', '4'];
  const randomTeammate = '5';
  const opponents = ['6', '7', '8', '9', '10'];

  const match = createMatchCandidate({
    mySteamId64: self,
    map: 'de_anubis',
    mode: 'competitive',
    detectedAtIso: '2026-06-24T00:00:00.000Z',
    knownTeammateIds: friends,
  });
  assert.strictEqual(isLocalTeamComplete(match), false);

  // Random 5th teammate revealed via GSI's player-rotation channel (the only
  // per-player channel GSI sends in competitive — it never reveals opponents).
  applyGsiPlayer(match, { steamid: randomTeammate, name: 'Skurtner' }, '2026-06-24T00:01:05.000Z');
  assert.strictEqual(isLocalTeamComplete(match), true);
  assert.strictEqual(match.confidence, 'team_known');

  // A stale coplay entry (older than the match) must not be mistaken for an opponent.
  onRecentPlayersSnapshot(match, [
    { steamId: opponents[0], name: 'Stale', coplayTime: Math.floor(new Date('2026-06-23T23:00:00.000Z').getTime() / 1000) },
  ], '2026-06-24T00:02:00.000Z');
  assert.strictEqual(match.opponentSteamIds.size, 0);

  // The real opponent coplay snapshot — fragmented coplayTime stamps, same as observed live.
  onRecentPlayersSnapshot(match, [
    { steamId: opponents[0], name: 'A', coplayTime: Math.floor(new Date('2026-06-24T00:00:05.000Z').getTime() / 1000) },
    { steamId: opponents[1], name: 'B', coplayTime: Math.floor(new Date('2026-06-24T00:00:09.000Z').getTime() / 1000) },
    { steamId: opponents[2], name: 'C', coplayTime: Math.floor(new Date('2026-06-24T00:01:30.000Z').getTime() / 1000) },
    { steamId: opponents[3], name: 'D', coplayTime: Math.floor(new Date('2026-06-24T00:01:30.000Z').getTime() / 1000) },
    { steamId: opponents[4], name: 'E', coplayTime: Math.floor(new Date('2026-06-24T00:02:00.000Z').getTime() / 1000) },
    { steamId: randomTeammate, name: 'Skurtner', coplayTime: Math.floor(new Date('2026-06-24T00:02:00.000Z').getTime() / 1000) },
  ], '2026-06-24T00:02:05.000Z');

  assert.strictEqual(isOpponentSetComplete(match), true);
  assert.strictEqual(match.confidence, 'team_classified');
  for (const id of opponents) assert.strictEqual(getTeamRelation(match, id), 'opponent');
  for (const id of [...friends, randomTeammate]) assert.strictEqual(getTeamRelation(match, id), 'teammate');
  assert.strictEqual(getTeamRelation(match, self), 'self');

  const record = buildSavedMatchRecord(match);
  assert.strictEqual(record.players.length, 10);
  assert.strictEqual(record.confidence, 'team_classified');

  console.log('match-detector self-check passed');
}
