import type {
  PlayerRecommendations,
  RecommendationReasonType,
} from '../../types/tips';
import { getInjuryStatusLabel } from './injuryStatus';

export type EntrySource = 'current' | 'bench' | 'starting' | 'free_agent';

export interface ComparisonEntry {
  name: string;
  team?: string;
  score: number;
  source: EntrySource;
  /** Difference from the current player's score; undefined for the player */
  gap?: number;
  action?: 'START' | 'ADD';
  injuryStatus?: string;
}

export interface ComparisonView {
  /** The player whose icon was clicked */
  playerName: string;
  position?: string;
  leagueName?: string;
  teamName?: string;
  /** Every option, best score first, including the current player */
  entries: ComparisonEntry[];
  /** Index of the current player within entries */
  currentIndex: number;
  /** Why the top option beats the current player, best first */
  factors: string[];
  /**
   * What kind of call this is. A bye or an injury is not a judgement about
   * the player, so the scores, the gap and the "either option is reasonable"
   * hedge all have to stay out of the way.
   */
  kind: RecommendationReasonType;
  /** The single recommended move, or null when the player is already best */
  headline: string | null;
  /**
   * A free agent who grades out only fractionally higher. The ADD pill on its
   * own reads as "go spend a waiver claim", which is not the advice when the
   * margin is this thin.
   */
  marginalFreeAgent?: string;
  /** True when the best alternative is only marginally better */
  isMarginal: boolean;
}

const BENCH_SLOTS = ['BN', 'BENCH', 'IR'];

/**
 * Below this score gap an "upgrade" is not meaningfully better. Real
 * recommendations routinely clear it by an order of magnitude, so treating
 * these as equivalent avoids presenting a coin flip as a clear win.
 */
export const MARGINAL_GAP = 0.15;

function sourceForSlot(slot?: string): EntrySource {
  if (!slot) return 'bench';
  return BENCH_SLOTS.includes(slot.toUpperCase()) ? 'bench' : 'starting';
}

/**
 * Flatten start/bench and waiver recommendations into one ranked comparison.
 *
 * The two kinds of recommendation answer the same question - "is there a
 * better option at this spot?" - so presenting them as separate lists left
 * the user to merge them mentally. Ranking every option against the current
 * player turns it into one decision.
 */
export function buildComparisonView(
  recommendations: PlayerRecommendations,
  playerName: string
): ComparisonView {
  const { startBench, waiverUpgrades } = recommendations;
  const firstWaiver = waiverUpgrades?.[0];

  const currentScore =
    startBench?.weighted_score ?? firstWaiver?.rostered_weighted_score ?? 0;
  const currentTeam = startBench?.team ?? firstWaiver?.rostered_player_team;
  const currentSlot = startBench?.slot;

  const entries: ComparisonEntry[] = [
    {
      name: startBench?.name ?? firstWaiver?.rostered_player_name ?? playerName,
      team: currentTeam,
      score: currentScore,
      source: 'current',
      injuryStatus:
        startBench?.injury_status ?? firstWaiver?.rostered_injury_status,
    },
  ];

  // The roster alternative, when there is one. A placeholder comparison (used
  // when no real replacement exists) carries a sentinel score of 0 or 100.
  if (
    startBench &&
    startBench.comparison_name &&
    startBench.comparison_score !== 100 &&
    startBench.comparison_score !== 0
  ) {
    // On a start tip the counterpart is the player being beaten, not the one
    // coming in - the tip already names who to start. Pinning a green START
    // on him said the opposite of the headline, next to a negative gap.
    const counterpartComesIn = startBench.recommendation !== 'START';

    entries.push({
      name: startBench.comparison_name,
      team: startBench.comparison_team,
      score: startBench.comparison_score,
      source: sourceForSlot(startBench.comparison_slot),
      action:
        counterpartComesIn &&
        sourceForSlot(startBench.comparison_slot) === 'bench'
          ? 'START'
          : undefined,
    });
  }

  for (const upgrade of waiverUpgrades ?? []) {
    entries.push({
      name: upgrade.waiver_player_name,
      team: upgrade.waiver_player_team,
      score: upgrade.waiver_weighted_score,
      source: 'free_agent',
      action: 'ADD',
      injuryStatus: upgrade.waiver_injury_status,
    });
  }

  entries.sort((a, b) => b.score - a.score);
  for (const entry of entries) {
    if (entry.source !== 'current') entry.gap = entry.score - currentScore;
  }

  const currentIndex = entries.findIndex((e) => e.source === 'current');
  const best = entries[0];
  const isBestAlready = best.source === 'current';
  const runnerUp = isBestAlready ? entries[1] : undefined;

  // Tips cached before reason_type shipped carry no kind, and a ranking call
  // is what they all were
  const kind = startBench?.reason_type ?? 'ranking';
  const isUnavailable = kind === 'bye' || kind === 'injury';

  // A lineup change is free and can be made right now; a waiver claim costs
  // something and may not even be available. So when the tip is "put this
  // player in your lineup", that is the headline - ranking him against the
  // free agent pool instead buried the very instruction the icon advertises,
  // and a start tip opened on "Hunter Henry is a slight edge over Mitchell
  // Evans".
  const action = startBench?.recommendation;
  const leadsWithLineupMove = action === 'START' || action === 'MOVE';

  // What a lineup move is actually weighed against: the other players already
  // on the roster, not the waiver wire
  const rosterRunnerUp = entries.find(
    (e) => e.source !== 'current' && e.source !== 'free_agent'
  );

  // When the player leads, the margin that matters is over the next option,
  // not over themselves
  const decidingGap = leadsWithLineupMove
    ? Math.abs(rosterRunnerUp?.gap ?? Number.POSITIVE_INFINITY)
    : isBestAlready
      ? Math.abs(runnerUp?.gap ?? Number.POSITIVE_INFINITY)
      : (best.gap ?? 0);

  // A player who cannot take the field is not in a close call with anyone.
  // Letting the score gap decide here produced "Javonte Williams is a slight
  // edge over Christian McCaffrey" for a player on bye, and - because the
  // real reason was rendered only when the gap was wide - suppressed the one
  // sentence that explained the tip.
  const isMarginal = kind === 'ranking' && decidingGap < MARGINAL_GAP;

  // Factors have to describe whatever the headline is about, which is not
  // always the top-scoring option
  const headlineIsFreeAgent =
    !leadsWithLineupMove && best.source === 'free_agent';
  const factors =
    (headlineIsFreeAgent
      ? waiverUpgrades?.find((u) => u.waiver_player_name === best.name)?.factors
      : startBench?.factors) ?? [];

  const topFreeAgent = entries.find((e) => e.source === 'free_agent');
  const topFreeAgentGap = topFreeAgent?.gap ?? 0;
  const marginalFreeAgent =
    topFreeAgent && topFreeAgentGap > 0 && topFreeAgentGap < MARGINAL_GAP
      ? topFreeAgent.name
      : undefined;

  return {
    playerName,
    position: startBench?.position,
    leagueName: startBench?.league_name ?? firstWaiver?.league_name,
    teamName: startBench?.team_name ?? firstWaiver?.team_name,
    entries,
    currentIndex,
    factors,
    kind,
    headline: isUnavailable
      ? buildUnavailableHeadline(
          kind,
          entries[currentIndex].name,
          startBench?.injury_status
        )
      : kind === 'slot_change'
        ? buildSlotChangeHeadline(
            entries[currentIndex].name,
            startBench?.slot,
            startBench?.position
          )
        : leadsWithLineupMove
          ? buildStartHeadline(
              entries[currentIndex],
              rosterRunnerUp,
              isMarginal
            )
          : buildHeadline(
              entries[0],
              entries[currentIndex],
              runnerUp,
              isMarginal
            ),
    marginalFreeAgent,
    isMarginal,
  };
}

/**
 * Say what to do with the player, not where he lands in a league-wide ranking.
 *
 * Only a player already in the lineup is worth naming as the one he displaces:
 * a bench counterpart is not giving anything up, and a free agent is a
 * different, costlier decision.
 */
function buildStartHeadline(
  current: ComparisonEntry,
  rosterRunnerUp: ComparisonEntry | undefined,
  isMarginal: boolean
): string {
  if (rosterRunnerUp?.source === 'starting') {
    return isMarginal
      ? `${current.name} is a slight edge over ${rosterRunnerUp.name}`
      : `Start ${current.name} over ${rosterRunnerUp.name}`;
  }

  return `Start ${current.name}`;
}

/**
 * A slot change is an instruction, not a verdict. The player is already in
 * the lineup and stays there - only which slot he occupies is in question -
 * so ranking him against the bench player taking his old slot would say
 * nothing useful.
 */
function buildSlotChangeHeadline(
  name: string,
  fromSlot?: string,
  toPosition?: string
): string {
  if (!fromSlot || !toPosition) return `Move ${name} to another slot`;
  return `Move ${name} from ${fromSlot} to ${toPosition}`;
}

/**
 * State the fact, not a comparison. Nothing about who outscores whom matters
 * when the player has no game to play.
 */
function buildUnavailableHeadline(
  kind: RecommendationReasonType,
  name: string,
  injuryStatus?: string
): string {
  if (kind === 'bye') return `${name} is on bye - no game this week`;

  return injuryStatus
    ? `${name} is listed as ${getInjuryStatusLabel(injuryStatus)}`
    : `${name} is not expected to play this week`;
}

function buildHeadline(
  best: ComparisonEntry,
  current: ComparisonEntry,
  runnerUp: ComparisonEntry | undefined,
  isMarginal: boolean
): string | null {
  // The clicked player already tops the list. For a start recommendation
  // that is the normal case - they are the best option and simply are not
  // in the lineup - so say what to do rather than falling silent.
  if (best.source === 'current') {
    if (!runnerUp) return null;

    if (isMarginal) {
      return `${current.name} is a slight edge over ${runnerUp.name}`;
    }

    return runnerUp.source === 'starting'
      ? `Start ${current.name} over ${runnerUp.name}`
      : `Start ${current.name}`;
  }

  if (isMarginal) {
    return `${best.name} is a slight edge over ${current.name}`;
  }

  return best.source === 'free_agent'
    ? `Replace ${current.name} with ${best.name}`
    : `Start ${best.name} over ${current.name}`;
}
