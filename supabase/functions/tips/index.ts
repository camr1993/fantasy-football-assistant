import { logger, performance } from '../utils/logger.ts';
import { corsHeaders } from '../utils/constants.ts';
import { getYahooUserTokens } from '../utils/userTokenManager.ts';
import { getUserFromRequest, createAuthErrorResponse } from '../utils/auth.ts';
import { supabase } from '../utils/supabase.ts';
import { getCurrentNFLSeasonYear } from '../utils/syncHelpers.ts';
import { getUserLeagues } from './utils/getUserLeagues.ts';
import { extractYahooPlayerId } from './utils/yahooPlayerId.ts';
import {
  getWaiverWirePlayers,
  getWaiverWireRecommendations,
  WaiverWirePlayer,
  WaiverWireRecommendation,
} from './services/waiverWire/index.ts';
import {
  getStartBenchRecommendations,
  StartBenchRecommendation,
} from './services/startBench/index.ts';
import { supportsSlotChanges } from './utils/clientVersion.ts';

Deno.serve(async (req) => {
  const timer = performance.start('tips_request');

  logger.info('Tips request received', {
    method: req.method,
    url: req.url,
    headers: Object.fromEntries(req.headers.entries()),
  });

  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    logger.info('Handling CORS preflight request');
    timer.end();
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  if (req.method !== 'POST') {
    logger.warn('Invalid method for tips', { method: req.method });
    timer.end();
    return new Response('Method not allowed', {
      status: 405,
      headers: { ...corsHeaders },
    });
  }

  // Which recommendation kinds this caller can render. The body is optional
  // and older builds send no version, so a failure to read it means "old".
  let allowSlotChanges = false;
  try {
    const body = await req.json();
    allowSlotChanges = supportsSlotChanges(body?.client_version);
  } catch {
    // No body, or not JSON - nothing to learn, keep the conservative default
  }

  try {
    // Authenticate the request using JWT from Authorization header
    const { user, error: authError } = await getUserFromRequest(req);

    if (authError || !user) {
      logger.error('Authentication failed', { error: authError });
      timer.end();
      return createAuthErrorResponse(
        authError || 'Authentication required',
        corsHeaders
      );
    }

    const userId = user.id;
    logger.info('Request authenticated via JWT', { userId });

    logger.info('Tips request for user', { userId });

    // Get user's Yahoo tokens (with automatic refresh if needed)
    const userTokens = await getYahooUserTokens(userId);
    if (!userTokens) {
      logger.error('Failed to get user Yahoo tokens', { userId });
      timer.end();
      return new Response(
        JSON.stringify({
          code: 401,
          message:
            'Failed to get user tokens. Please re-authenticate with Yahoo.',
        }),
        {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    logger.info('User Yahoo tokens validated', { userId });

    // Determine the season from the calendar, then use the newest week whose
    // scores are complete. Taking the global max from league_calcs would serve
    // last season's final week through the offseason; taking this season's max
    // would serve a week still in progress, which only holds scores for players
    // whose game has already kicked off - so mid-week, when a user is actually
    // setting their lineup, there would be almost nothing to recommend.
    const seasonYear = getCurrentNFLSeasonYear();

    const { data: lastCompleteWeek, error: calcsError } = await supabase.rpc(
      'get_last_complete_week',
      { p_season_year: seasonYear }
    );

    if (calcsError) {
      logger.error('Failed to get last complete week from league_calcs', {
        seasonYear,
        error: calcsError,
      });
      timer.end();
      return new Response(
        JSON.stringify({
          code: 500,
          message: 'Failed to determine current NFL week',
        }),
        {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    if (lastCompleteWeek === null || lastCompleteWeek === undefined) {
      // No calcs for this season yet (preseason, or syncs have not caught up).
      // Return empty rather than falling back to a previous season's numbers.
      logger.warn('No league_calcs for current season yet', { seasonYear });
      timer.end();
      return new Response(
        JSON.stringify({
          waiver_wire: {},
          waiver_wire_recommendations: [],
          start_bench_recommendations: [],
          user_teams: [],
          rostered_players: [],
          current_week: null,
          next_week: null,
          season_year: seasonYear,
          message: `No data available yet for the ${seasonYear} season`,
        }),
        {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    // currentWeek is the newest week with complete scores; nextWeek is the one
    // being played or about to be, which is what lineup advice is actually for
    const currentWeek = lastCompleteWeek as number;
    const nextWeek = currentWeek + 1;

    logger.info('Using last complete NFL week', {
      currentWeek,
      nextWeek,
      seasonYear,
    });

    // Get user's leagues
    const uniqueLeagues = await getUserLeagues(userId, seasonYear);

    if (uniqueLeagues.size === 0) {
      logger.warn('No leagues found for user', { userId });
      timer.end();
      return new Response(
        JSON.stringify({
          waiver_wire: [],
          start_bench_recommendations: [],
          message: 'No leagues found for user',
        }),
        {
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
          },
        }
      );
    }

    // Get user teams for start/bench recommendations
    const { data: userTeams } = await supabase
      .from('teams')
      .select(
        'id, league_id, yahoo_team_id, name, leagues!inner(name, season_year)'
      )
      .eq('user_id', userId)
      .eq('leagues.season_year', seasonYear);

    interface UserTeam {
      id: string;
      league_id: string;
      yahoo_team_id: string;
      name: string;
      leagues:
        | { name: string; season_year: number }
        | { name: string; season_year: number }[];
    }

    // Extract Yahoo roster URLs for user teams
    interface UserTeamInfo {
      team_id: string;
      team_name: string;
      league_id: string;
      yahoo_league_id: string;
      league_name: string;
      roster_url: string;
    }

    const userTeamInfos: UserTeamInfo[] = [];
    for (const team of (userTeams || []) as UserTeam[]) {
      // Extract Yahoo league ID and team ID from yahoo_team_id
      // Format: "422.l.869919.t.5" -> leagueId=869919, teamId=5
      const match = team.yahoo_team_id?.match(/\.l\.(\d+)\.t\.(\d+)/);
      if (match) {
        const [, yahooLeagueId, yahooTeamId] = match;
        const leagueData = Array.isArray(team.leagues)
          ? team.leagues[0]
          : team.leagues;
        userTeamInfos.push({
          team_id: team.id,
          team_name: team.name,
          league_id: team.league_id,
          yahoo_league_id: yahooLeagueId,
          league_name: leagueData?.name || 'Unknown League',
          roster_url: `https://football.fantasysports.yahoo.com/f1/${yahooLeagueId}/${yahooTeamId}`,
        });
      }
    }

    // The extension needs to know which players on a Yahoo page belong to the
    // user, so it can show a loading or all-clear state on them rather than on
    // every player on the page (opponents included).
    const userTeamIdList = ((userTeams || []) as UserTeam[]).map((t) => t.id);
    const rosteredPlayers: Array<{
      league_id: string;
      yahoo_player_id: string;
    }> = [];

    if (userTeamIdList.length > 0) {
      const { data: rosterRows, error: rosterError } = await supabase
        .from('roster_entry')
        .select('league_id, players!inner(yahoo_player_id)')
        .in('team_id', userTeamIdList);

      if (rosterError) {
        logger.warn('Failed to fetch rostered players for user', {
          userId,
          error: rosterError,
        });
      }

      for (const row of (rosterRows || []) as Array<{
        league_id: string;
        players:
          | { yahoo_player_id: string }
          | { yahoo_player_id: string }[]
          | null;
      }>) {
        const player = Array.isArray(row.players)
          ? row.players[0]
          : row.players;
        const yahooId = extractYahooPlayerId(player?.yahoo_player_id);
        if (yahooId) {
          rosteredPlayers.push({
            league_id: row.league_id,
            yahoo_player_id: yahooId,
          });
        }
      }
    }

    const allWaiverWireResults: WaiverWirePlayer[] = [];
    const allWaiverWireRecommendations: WaiverWireRecommendation[] = [];
    const allStartBenchResults: StartBenchRecommendation[] = [];

    // Process each league
    for (const [leagueId, league] of uniqueLeagues) {
      // Get waiver wire players
      const waiverWirePlayers = await getWaiverWirePlayers(
        leagueId,
        league.name,
        seasonYear,
        currentWeek,
        nextWeek
      );
      allWaiverWireResults.push(...waiverWirePlayers);

      // Get start/bench recommendations for user's teams in this league
      const userTeamIds = ((userTeams || []) as UserTeam[])
        .filter((t) => t.league_id === leagueId)
        .map((t) => t.id);

      if (userTeamIds.length > 0) {
        const recommendations = await getStartBenchRecommendations(
          leagueId,
          league.name,
          seasonYear,
          currentWeek,
          nextWeek,
          userTeamIds,
          allowSlotChanges
        );
        allStartBenchResults.push(...recommendations);

        // Get waiver wire recommendations (compare rostered players to waiver wire)
        const waiverRecommendations = await getWaiverWireRecommendations(
          leagueId,
          league.name,
          seasonYear,
          currentWeek,
          userTeamIds,
          waiverWirePlayers
        );
        allWaiverWireRecommendations.push(...waiverRecommendations);
      }
    }

    // Group waiver wire by position
    const waiverWireByPosition: Record<string, WaiverWirePlayer[]> = {};
    for (const player of allWaiverWireResults) {
      if (!waiverWireByPosition[player.position]) {
        waiverWireByPosition[player.position] = [];
      }
      waiverWireByPosition[player.position].push(player);
    }

    timer.end();
    return new Response(
      JSON.stringify({
        waiver_wire: waiverWireByPosition,
        waiver_wire_recommendations: allWaiverWireRecommendations,
        start_bench_recommendations: allStartBenchResults,
        user_teams: userTeamInfos,
        rostered_players: rosteredPlayers,
        current_week: currentWeek,
        next_week: nextWeek,
        season_year: seasonYear,
      }),
      {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      }
    );
  } catch (error) {
    logger.error('Error in tips function', error);
    timer.end();
    return new Response(
      JSON.stringify({
        error: 'Internal server error',
        message: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      }),
      {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      }
    );
  }
});

/* To invoke locally:

  1. Run `supabase start` (see: https://supabase.com/docs/reference/cli/supabase-start)
  2. Make an HTTP request:

  curl -i --location --request POST 'http://127.0.0.1:54321/functions/v1/tips' \
    --header 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0' \
    --header 'Content-Type: application/json' \
    --data '{"name":"Functions"}'

*/
