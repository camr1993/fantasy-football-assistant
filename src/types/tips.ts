// Tips Response Types

export interface RecommendationConfidence {
  level: 1 | 2 | 3;
  label: string;
}

export interface WaiverWirePlayer {
  position: string;
  player_id: string;
  name: string;
  team: string;
  yahoo_player_id: string;
  weighted_score: number;
  league_id: string;
  league_name: string;
}

export interface WaiverWireRecommendation {
  waiver_player_id: string;
  waiver_yahoo_player_id: string;
  waiver_player_name: string;
  waiver_player_team: string;
  waiver_player_position: string;
  waiver_weighted_score: number;
  waiver_injury_status?: string;
  rostered_player_id: string;
  rostered_yahoo_player_id: string;
  rostered_player_name: string;
  rostered_player_team: string;
  rostered_weighted_score: number;
  rostered_injury_status?: string;
  league_id: string;
  league_name: string;
  team_id: string;
  team_name: string;
  recommendation: 'ADD';
  reason: string;
  factors?: string[];
  confidence: RecommendationConfidence;
}

/**
 * Why a recommendation exists. A ranking call and an availability call reduce
 * to the same START/BENCH verdict, so the kind has to travel with it.
 */
export type RecommendationReasonType =
  | 'ranking'
  | 'bye'
  | 'injury'
  | 'slot_change';

export interface StartBenchRecommendation {
  player_id: string;
  yahoo_player_id: string;
  name: string;
  position: string;
  team: string;
  slot: string;
  weighted_score: number;
  comparison_score: number;
  comparison_name: string;
  comparison_team?: string;
  comparison_slot?: string;
  factors?: string[];
  league_id: string;
  league_name: string;
  team_id: string;
  team_name: string;
  recommendation: 'START' | 'BENCH' | 'MOVE';
  reason_type?: RecommendationReasonType;
  reason: string;
  confidence: RecommendationConfidence;
  injury_status?: string;
}

export interface UserTeamInfo {
  team_id: string;
  team_name: string;
  league_id: string;
  yahoo_league_id: string;
  league_name: string;
  roster_url: string;
}

/** A player on one of the user's rosters, keyed the way the Yahoo DOM is */
export interface RosteredPlayerRef {
  league_id: string;
  yahoo_player_id: string;
}

export interface TipsResponse {
  waiver_wire: Record<string, WaiverWirePlayer[]>;
  waiver_wire_recommendations: WaiverWireRecommendation[];
  start_bench_recommendations: StartBenchRecommendation[];
  user_teams: UserTeamInfo[];
  rostered_players: RosteredPlayerRef[];
  current_week: number;
  next_week: number;
  season_year: number;
}

// Player recommendations indexed by Yahoo player ID (the numeric part)
export interface PlayerRecommendations {
  startBench?: StartBenchRecommendation;
  waiverUpgrades?: WaiverWireRecommendation[];
}

/**
 * Recommendations keyed by league ID, then by numeric Yahoo player ID.
 *
 * Yahoo player IDs are stable across leagues, so a flat player-keyed map lets
 * one league's recommendation overwrite another's for any player rostered in
 * both. The league dimension keeps them separate and lets the content script
 * show only what applies to the league page being viewed.
 */
export type PlayerRecommendationsMap = Record<
  string,
  Record<string, PlayerRecommendations>
>;
