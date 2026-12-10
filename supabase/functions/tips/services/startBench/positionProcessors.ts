import { getStartingSlotsForPosition, isFlexSlot } from './rosterSlots.ts';
import {
  generateStartReason,
  generateBenchReason,
  generateInjuryReason,
  generateByeWeekReason,
  generateFlexStartReason,
  generateFlexBenchReason,
  generateFlexPromotionReason,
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
  counterpart: PlayerGroup | undefined,
  player: PlayerGroup,
  fallback: ComparisonInfo,
  /**
   * Whether the counterpart is the stronger of the two. On a start tip he is
   * not - he is the player being beaten - and computing the factors in the
   * fixed direction listed the loser's advantages under "Why", as though they
   * were the case for making the move.
   */
  counterpartIsBetter = true
): ComparisonInfo {
  if (!counterpart) return fallback;

  return {
    score: counterpart.weighted_score,
    name: counterpart.name,
    team: counterpart.team,
    slot: counterpart.slot,
    factors: counterpartIsBetter
      ? getComparisonFactors(counterpart, player)
      : getComparisonFactors(player, counterpart),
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
 * A starting slot at a position with nobody available to fill it, because the
 * player holding it cannot play and the bench has no cover.
 */
export interface PositionShortfall {
  position: string;
  /** How many of the position's starting slots would sit empty */
  count: number;
  /** The unavailable players whose slots these are */
  vacatedBy: string[];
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
  positionShortfalls: Map<string, PositionShortfall[]>;
} {
  const recommendations: StartBenchRecommendation[] = [];
  const playersFillingPositionSlots = new Map<string, Set<string>>();
  const positionShortfalls = new Map<string, PositionShortfall[]>();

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

    // Slots that nobody on the bench can fill. The flex pass cannot see this,
    // so without recording it a starting slot left empty by a bye simply went
    // unmentioned even when a flex-slot player of that position could cover it.
    const shortfall = Math.max(0, openSlots - sorted.length);
    if (shortfall > 0) {
      const vacatedBy = candidates
        .filter(
          (p) =>
            !BENCH_SLOTS.includes(p.slot?.toUpperCase() || '') &&
            (injuredPlayerIds.has(p.player_id) ||
              byeWeekPlayerIds.has(p.player_id))
        )
        .map((p) => p.name);

      if (!positionShortfalls.has(teamId)) positionShortfalls.set(teamId, []);
      positionShortfalls.get(teamId)!.push({
        position,
        count: shortfall,
        vacatedBy,
      });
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
          ? // The player being displaced, so the UI can show who moves out.
            // The one at the cutoff is not necessarily him - he may be
            // another bench player who was never in the lineup - so look for
            // the best-ranked starter falling outside the open slots.
            (sorted
              .slice(openSlots)
              .find(
                (p) => !BENCH_SLOTS.includes(p.slot?.toUpperCase() || '')
              ) ?? sorted[openSlots])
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

        const comparison: ComparisonInfo = toComparison(
          counterpart,
          player,
          { score: 0, name: shouldStartAtPosition ? 'starter' : 'bench' },
          !shouldStartAtPosition
        );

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

  return { recommendations, playersFillingPositionSlots, positionShortfalls };
}

/**
 * Move a flex-slot player into a starting slot his position has left empty.
 *
 * The position pass and the flex pass each own their own slots and never talk,
 * so a player sitting in W/R/T was invisible to the RB pass. With McCaffrey at
 * one RB and the other on bye, the only remaining RB was in the flex and the
 * slot simply sat empty - no tip, nothing to act on. Promoting him and letting
 * the flex pass backfill from the bench is strictly better than leaving a slot
 * unfilled.
 *
 * Mutates playersFillingPositionSlots so the flex pass knows the promoted
 * player is spoken for and fills the flex slot he vacates.
 */
export function processFlexPromotions(
  positionGroups: Map<string, PlayerGroup[]>,
  playersFillingPositionSlots: Map<string, Set<string>>,
  positionShortfalls: Map<string, PositionShortfall[]>,
  existingRecommendations: StartBenchRecommendation[],
  injuredPlayerIds: Set<string>,
  byeWeekPlayerIds: Set<string>,
  injuryStatusMap: Map<string, string>
): StartBenchRecommendation[] {
  const recommendations: StartBenchRecommendation[] = [];

  // The groups are keyed by position, and a promotion has to look across them
  const playersByTeam = new Map<string, PlayerGroup[]>();
  for (const [, players] of positionGroups) {
    for (const player of players) {
      if (!playersByTeam.has(player.team_id)) {
        playersByTeam.set(player.team_id, []);
      }
      playersByTeam.get(player.team_id)!.push(player);
    }
  }

  const isAvailable = (p: PlayerGroup) =>
    p.has_score &&
    !injuredPlayerIds.has(p.player_id) &&
    !byeWeekPlayerIds.has(p.player_id);

  const byScore = (a: PlayerGroup, b: PlayerGroup) =>
    (b.weighted_score || 0) - (a.weighted_score || 0);

  for (const [teamId, shortfalls] of positionShortfalls) {
    const teamPlayers = playersByTeam.get(teamId) || [];

    if (!playersFillingPositionSlots.has(teamId)) {
      playersFillingPositionSlots.set(teamId, new Set());
    }
    const filling = playersFillingPositionSlots.get(teamId)!;

    // Bench players who can take over a flex slot a promotion empties. With
    // none, promoting only relocates the empty slot, so it is not worth a tip.
    const backfill = teamPlayers
      .filter(
        (p) =>
          FLEX_ELIGIBLE_POSITIONS.includes(p.position) &&
          BENCH_SLOTS.includes(p.slot?.toUpperCase() || '') &&
          isAvailable(p) &&
          !filling.has(p.player_id)
      )
      .sort(byScore);

    const promoted: PlayerGroup[] = [];

    for (const shortfall of shortfalls) {
      const flexCandidates = teamPlayers
        .filter(
          (p) =>
            p.position === shortfall.position &&
            isFlexSlot(p.slot) &&
            isAvailable(p) &&
            !promoted.includes(p)
        )
        .sort(byScore);

      for (let i = 0; i < shortfall.count; i++) {
        // Each promotion empties one flex slot, so there can only be as many
        // promotions as the bench can cover
        if (promoted.length >= backfill.length) break;

        const player = flexCandidates[i];
        if (!player) break;

        const replacement = backfill[promoted.length];
        promoted.push(player);
        filling.add(player.player_id);

        recommendations.push(
          createRecommendation(
            player,
            'MOVE',
            'slot_change',
            generateFlexPromotionReason(
              player,
              shortfall.position,
              shortfall.vacatedBy
            ),
            {
              score: replacement.weighted_score,
              name: replacement.name,
              team: replacement.team,
              slot: replacement.slot,
            },
            injuryStatusMap.get(player.player_id)
          )
        );

        creditSlotCover(
          existingRecommendations,
          teamId,
          shortfall.position,
          player
        );
      }
    }
  }

  return recommendations;
}

/**
 * Point the bye or injury tip at the player now covering its slot.
 *
 * The two tips hang off different players, so on its own the benched player's
 * modal would still say nobody can fill the slot while another tip quietly
 * handles it.
 */
function creditSlotCover(
  recommendations: StartBenchRecommendation[],
  teamId: string,
  position: string,
  cover: PlayerGroup
): void {
  for (const rec of recommendations) {
    if (
      rec.team_id !== teamId ||
      rec.position !== position ||
      (rec.reason_type !== 'bye' && rec.reason_type !== 'injury')
    ) {
      continue;
    }

    rec.reason = `${rec.reason} ${cover.name} can cover ${position} from your ${cover.slot} slot.`;
    rec.comparison_name = cover.name;
    rec.comparison_score = cover.weighted_score;
    rec.comparison_team = cover.team;
    rec.comparison_slot = cover.slot;
  }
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

  // A player with no score for the week we rank on is left where he is - we
  // have no basis for an opinion - so a flex slot he occupies is not actually
  // open. The position pass already accounts for this; without the same count
  // here the flex slot read as empty and the best bench option was told to
  // start into a spot nobody was being asked to vacate, producing a lone
  // "Start Mitchell Evans" with no corresponding bench tip anywhere.
  const flexSlotsHeldWithoutScore = new Map<string, number>();
  for (const [, players] of positionGroups) {
    for (const player of players) {
      if (!isFlexSlot(player.slot)) continue;
      if (player.has_score) continue;
      if (injuredPlayerIds.has(player.player_id)) continue;
      if (byeWeekPlayerIds.has(player.player_id)) continue;

      flexSlotsHeldWithoutScore.set(
        player.team_id,
        (flexSlotsHeldWithoutScore.get(player.team_id) ?? 0) + 1
      );
    }
  }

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
    const openFlexSlots = Math.max(
      0,
      flexSlots - (flexSlotsHeldWithoutScore.get(teamId) ?? 0)
    );

    const sortedFlex = [...players].sort(
      (a, b) => (b.weighted_score || 0) - (a.weighted_score || 0)
    );

    for (let i = 0; i < sortedFlex.length; i++) {
      const player = sortedFlex[i];
      const isStartingSlot = !BENCH_SLOTS.includes(
        player.slot?.toUpperCase() || ''
      );
      const shouldStartAsFlex = i < openFlexSlots;
      const injuryStatus = injuryStatusMap.get(player.player_id);

      const alreadyRecommended = [
        ...existingRecommendations,
        ...recommendations,
      ].some((r) => r.player_id === player.player_id && r.team_id === teamId);
      if (alreadyRecommended) continue;

      if (isStartingSlot !== shouldStartAsFlex) {
        const reason = shouldStartAsFlex
          ? generateFlexStartReason(player, sortedFlex, i, openFlexSlots)
          : generateFlexBenchReason(player, sortedFlex, i, openFlexSlots);

        let comparison: ComparisonInfo;
        if (shouldStartAsFlex) {
          // The player who actually loses the slot is the best-ranked flex
          // incumbent falling outside it. Taking the player at the cutoff
          // instead named whoever happened to rank next - usually another
          // bench player, who was not in the lineup to be displaced.
          const displaced =
            sortedFlex.slice(openFlexSlots).find((p) => isFlexSlot(p.slot)) ??
            sortedFlex[openFlexSlots];

          comparison = toComparison(
            displaced,
            player,
            { score: 0, name: 'flex starter' },
            false
          );
        } else {
          comparison = toComparison(sortedFlex[openFlexSlots - 1], player, {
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
