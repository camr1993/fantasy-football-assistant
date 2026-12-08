import { getStartingSlotsForPosition, isFlexSlot } from './rosterSlots.ts';
import {
  generateStartReason,
  generateBenchReason,
  generateInjuryReason,
  generateByeWeekReason,
  generateFlexStartReason,
  generateFlexBenchReason,
  getComparisonFactors,
} from './reasonGenerators.ts';
import {
  createRecommendation,
  type ComparisonInfo,
} from './recommendationBuilder.ts';
import type { StartBenchRecommendation, PlayerGroup } from './types.ts';

const BENCH_SLOTS = ['BENCH', 'IR', 'BN'];
const FLEX_ELIGIBLE_POSITIONS = ['WR', 'RB', 'TE'];

/**
 * Describe the player on the other side of a recommendation, including why
 * they come out ahead, so the UI can rank them against the current player.
 */
function toComparison(
  better: PlayerGroup | undefined,
  worse: PlayerGroup,
  fallback: ComparisonInfo
): ComparisonInfo {
  if (!better) return fallback;

  return {
    score: better.weighted_score,
    name: better.name,
    team: better.team,
    slot: better.slot,
    factors: getComparisonFactors(better, worse),
  };
}

/**
 * The best player who could actually take a slot that is being vacated.
 *
 * Only someone on the bench is available to move. Searching the whole ranked
 * list returned whoever scored highest at the position, which was routinely a
 * player already in the lineup - so a bye-week tip read "Javonte Williams is
 * a slight edge over Christian McCaffrey" when McCaffrey was never out of the
 * lineup to begin with. `sorted` has already dropped injured and bye players,
 * so anyone it still holds can play.
 */
function bestBenchReplacement(
  sorted: PlayerGroup[],
  excludePlayerId: string
): PlayerGroup | undefined {
  return sorted.find(
    (p) =>
      p.player_id !== excludePlayerId &&
      BENCH_SLOTS.includes(p.slot?.toUpperCase() || '')
  );
}

interface RosterSlots {
  positions: Map<string, number>;
  flexSlots: number;
}

/**
 * Process standard (non-flex) position slots and generate recommendations
 */
export function processStandardPositions(
  positionGroups: Map<string, PlayerGroup[]>,
  rosterSlots: RosterSlots,
  injuredPlayerIds: Set<string>,
  byeWeekPlayerIds: Set<string>,
  injuryStatusMap: Map<string, string>
): {
  recommendations: StartBenchRecommendation[];
  playersFillingPositionSlots: Map<string, Set<string>>;
} {
  const recommendations: StartBenchRecommendation[] = [];
  const playersFillingPositionSlots = new Map<string, Set<string>>();

  for (const [, players] of positionGroups) {
    const position = players[0]?.position;
    const teamId = players[0]?.team_id;
    if (!position || !teamId) continue;

    // Players already in a flex slot are starting and are evaluated by the
    // flex pass, so they do not compete for position slots as well.
    const candidates = players.filter((p) => !isFlexSlot(p.slot));

    // Rank only the players who can actually start this week. Anyone who
    // cannot - injured, or on bye - still consumed a rank previously, which
    // both pushed eligible players out of the starting slots and let an
    // unavailable player be recommended to start.
    const sorted = candidates
      .filter(
        (p) =>
          p.has_score &&
          !injuredPlayerIds.has(p.player_id) &&
          !byeWeekPlayerIds.has(p.player_id)
      )
      .sort((a, b) => (b.weighted_score || 0) - (a.weighted_score || 0));

    const rankByPlayerId = new Map(sorted.map((p, i) => [p.player_id, i]));
    const startingSlots = getStartingSlotsForPosition(rosterSlots, position);

    // An unscored player in a starting slot is left where they are, so the
    // slot is not actually open. Counting it as open would recommend someone
    // into a spot nobody is being asked to vacate.
    const slotsHeldWithoutScore = candidates.filter(
      (p) =>
        !p.has_score &&
        !BENCH_SLOTS.includes(p.slot?.toUpperCase() || '') &&
        !injuredPlayerIds.has(p.player_id) &&
        !byeWeekPlayerIds.has(p.player_id)
    ).length;

    const openSlots = Math.max(0, startingSlots - slotsHeldWithoutScore);

    if (!playersFillingPositionSlots.has(teamId)) {
      playersFillingPositionSlots.set(teamId, new Set());
    }

    for (const player of candidates) {
      const slotUpper = player.slot?.toUpperCase() || '';
      const isBenchSlot = BENCH_SLOTS.includes(slotUpper);
      const isPositionStartingSlot = !isBenchSlot;
      const isInjured = injuredPlayerIds.has(player.player_id);
      const isOnBye = byeWeekPlayerIds.has(player.player_id);
      const injuryStatus = injuryStatusMap.get(player.player_id);
      const rank = rankByPlayerId.get(player.player_id);
      const shouldStartAtPosition = rank !== undefined && rank < openSlots;

      // Track players filling position slots
      if (shouldStartAtPosition) {
        playersFillingPositionSlots.get(teamId)!.add(player.player_id);
      }

      // Handle injured players currently in a starting slot
      if (isPositionStartingSlot && isInjured) {
        const replacement = bestBenchReplacement(sorted, player.player_id);
        const comparison = toComparison(replacement, player, {
          score: 100,
          name: 'any healthy player',
        });

        recommendations.push(
          createRecommendation(
            player,
            'BENCH',
            'injury',
            generateInjuryReason(player),
            comparison,
            injuryStatus
          )
        );
        continue;
      }

      // Handle players on bye week currently in a starting slot
      if (isPositionStartingSlot && isOnBye) {
        const replacement = bestBenchReplacement(sorted, player.player_id);
        const comparison = toComparison(replacement, player, {
          score: 100,
          name: 'any available player',
        });

        recommendations.push(
          createRecommendation(
            player,
            'BENCH',
            'bye',
            generateByeWeekReason(player),
            comparison,
            injuryStatus
          )
        );
        continue;
      }

      // An unavailable player sitting on the bench is already where they
      // should be, so there is nothing to recommend
      if (isInjured || isOnBye) continue;

      // No score for the week we rank on - most often a player who was on
      // bye then but plays this week. We have no basis for an opinion, so
      // say nothing, and treat a starting slot as still occupied so the flex
      // pass does not try to fill it.
      if (!player.has_score) {
        if (isPositionStartingSlot) {
          playersFillingPositionSlots.get(teamId)!.add(player.player_id);
        }
        continue;
      }

      // Recommend if slot doesn't match where they should be
      if (isPositionStartingSlot !== shouldStartAtPosition) {
        // Pick the counterpart first, then build both the comparison row and
        // the prose from it. Generating the reason independently let the
        // sentence cite a different player than the one on screen.
        const counterpart = shouldStartAtPosition
          ? // The player being displaced, so the UI can show who moves out
            sorted[openSlots]
          : // The player who takes the vacated slot is the best-ranked one
            // not already starting - naming someone already in the lineup
            // produced "Start X over Y" where X had nothing to move from
            (sorted
              .slice(0, openSlots)
              .find((p) => BENCH_SLOTS.includes(p.slot?.toUpperCase() || '')) ??
            sorted[openSlots - 1]);

        const reason = shouldStartAtPosition
          ? generateStartReason(player, sorted, rank, openSlots, counterpart)
          : generateBenchReason(player, sorted, rank, openSlots, counterpart);

        const comparison: ComparisonInfo = toComparison(counterpart, player, {
          score: 0,
          name: shouldStartAtPosition ? 'starter' : 'bench',
        });

        recommendations.push(
          createRecommendation(
            player,
            shouldStartAtPosition ? 'START' : 'BENCH',
            'ranking',
            reason,
            comparison,
            injuryStatus
          )
        );
      }
    }
  }

  return { recommendations, playersFillingPositionSlots };
}

/**
 * Process flex position slots and generate recommendations
 */
export function processFlexPositions(
  positionGroups: Map<string, PlayerGroup[]>,
  flexSlots: number,
  playersFillingPositionSlots: Map<string, Set<string>>,
  injuredPlayerIds: Set<string>,
  byeWeekPlayerIds: Set<string>,
  existingRecommendations: StartBenchRecommendation[],
  injuryStatusMap: Map<string, string>
): StartBenchRecommendation[] {
  if (flexSlots <= 0) return [];

  const recommendations: StartBenchRecommendation[] = [];
  const flexEligibleByTeam = new Map<string, PlayerGroup[]>();

  // Collect flex-eligible players (exclude injured and bye week players from flex consideration)
  for (const [, players] of positionGroups) {
    for (const player of players) {
      if (!FLEX_ELIGIBLE_POSITIONS.includes(player.position)) continue;
      if (
        playersFillingPositionSlots.get(player.team_id)?.has(player.player_id)
      )
        continue;
      if (injuredPlayerIds.has(player.player_id)) continue;
      if (byeWeekPlayerIds.has(player.player_id)) continue;
      // Same reasoning as the position pass: no score means no opinion
      if (!player.has_score) continue;

      if (!flexEligibleByTeam.has(player.team_id)) {
        flexEligibleByTeam.set(player.team_id, []);
      }
      flexEligibleByTeam.get(player.team_id)!.push(player);
    }
  }

  // Check for injured or bye week players currently in flex slots that need to be benched
  for (const [, players] of positionGroups) {
    for (const player of players) {
      if (!FLEX_ELIGIBLE_POSITIONS.includes(player.position)) continue;

      const slotUpper = player.slot?.toUpperCase() || '';
      const isBenchSlot = BENCH_SLOTS.includes(slotUpper);
      const isInFlexSlot = isFlexSlot(player.slot);
      const isInjured = injuredPlayerIds.has(player.player_id);
      const isOnBye = byeWeekPlayerIds.has(player.player_id);
      const injuryStatus = injuryStatusMap.get(player.player_id);

      const alreadyRecommended = existingRecommendations.some(
        (r) => r.player_id === player.player_id && r.team_id === player.team_id
      );
      if (alreadyRecommended) continue;

      // Handle injured players currently in a flex slot
      if (isInFlexSlot && !isBenchSlot && isInjured) {
        const teamFlexPlayers = flexEligibleByTeam.get(player.team_id) || [];
        const comparison = toComparison(
          bestBenchReplacement(teamFlexPlayers, player.player_id),
          player,
          { score: 100, name: 'any healthy player' }
        );

        recommendations.push(
          createRecommendation(
            player,
            'BENCH',
            'injury',
            generateInjuryReason(player),
            comparison,
            injuryStatus
          )
        );
        continue;
      }

      // Handle players on bye week currently in a flex slot
      if (isInFlexSlot && !isBenchSlot && isOnBye) {
        const teamFlexPlayers = flexEligibleByTeam.get(player.team_id) || [];
        const comparison = toComparison(
          bestBenchReplacement(teamFlexPlayers, player.player_id),
          player,
          { score: 100, name: 'any available player' }
        );

        recommendations.push(
          createRecommendation(
            player,
            'BENCH',
            'bye',
            generateByeWeekReason(player),
            comparison,
            injuryStatus
          )
        );
        continue;
      }
    }
  }

  // Generate flex recommendations per team
  for (const [teamId, players] of flexEligibleByTeam) {
    const sortedFlex = [...players].sort(
      (a, b) => (b.weighted_score || 0) - (a.weighted_score || 0)
    );

    for (let i = 0; i < sortedFlex.length; i++) {
      const player = sortedFlex[i];
      const isStartingSlot = !BENCH_SLOTS.includes(
        player.slot?.toUpperCase() || ''
      );
      const shouldStartAsFlex = i < flexSlots;
      const injuryStatus = injuryStatusMap.get(player.player_id);

      const alreadyRecommended = [
        ...existingRecommendations,
        ...recommendations,
      ].some((r) => r.player_id === player.player_id && r.team_id === teamId);
      if (alreadyRecommended) continue;

      if (isStartingSlot !== shouldStartAsFlex) {
        const reason = shouldStartAsFlex
          ? generateFlexStartReason(player, sortedFlex, i, flexSlots)
          : generateFlexBenchReason(player, sortedFlex, i, flexSlots);

        let comparison: ComparisonInfo;
        if (shouldStartAsFlex) {
          comparison = toComparison(sortedFlex[flexSlots], player, {
            score: 0,
            name: 'flex starter',
          });
        } else {
          comparison = toComparison(sortedFlex[flexSlots - 1], player, {
            score: 0,
            name: 'flex bench',
          });
        }

        recommendations.push(
          createRecommendation(
            player,
            shouldStartAsFlex ? 'START' : 'BENCH',
            'ranking',
            reason,
            comparison,
            injuryStatus
          )
        );
      }
    }
  }

  return recommendations;
}
