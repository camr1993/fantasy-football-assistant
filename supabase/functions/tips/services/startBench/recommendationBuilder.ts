import type {
  StartBenchRecommendation,
  PlayerGroup,
  RecommendationReasonType,
} from './types.ts';
import { calculateConfidence } from './confidence.ts';

export interface ComparisonInfo {
  score: number;
  name: string;
  /** NFL team of the comparison player, for display in the ranked list */
  team?: string;
  /** Roster slot of the comparison player, so the UI can say where they are */
  slot?: string;
  /** Why the better player wins, best first */
  factors?: string[];
}

/**
 * Create a recommendation object from player data and comparison info
 */
export function createRecommendation(
  player: PlayerGroup,
  recommendation: 'START' | 'BENCH' | 'MOVE',
  reasonType: RecommendationReasonType,
  reason: string,
  comparison: ComparisonInfo,
  injuryStatus?: string
): StartBenchRecommendation {
  const confidence = calculateConfidence(
    player.weighted_score,
    comparison.score,
    recommendation
  );

  return {
    player_id: player.player_id,
    yahoo_player_id: player.yahoo_player_id,
    name: player.name,
    position: player.position,
    team: player.team,
    slot: player.slot,
    weighted_score: player.weighted_score,
    comparison_score: comparison.score,
    comparison_name: comparison.name,
    comparison_team: comparison.team,
    comparison_slot: comparison.slot,
    factors: comparison.factors ?? [],
    league_id: player.league_id,
    league_name: player.league_name,
    team_id: player.team_id,
    team_name: player.team_name,
    recommendation,
    reason_type: reasonType,
    reason,
    confidence,
    injury_status: injuryStatus,
  };
}
