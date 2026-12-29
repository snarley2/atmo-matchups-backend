# ATMO — Store prompts, accounts, all-office roster, leaderboard

Uses the existing React/Vercel frontend and Express/Render backend with Supabase. Google Sheets remain read-only production inputs; application state is stored in Supabase. No new AI API or dependencies are required.

## Deploy
1. Back up your existing project and database. Extract this archive and copy the source files over your existing backend (keep your existing .git, .env, Render secret files and settings).
2. In Supabase SQL Editor, run supabase/rep-accounts.sql once. The backend also creates this table on first account use if the DB connection role has permission. Existing supabase/schema.sql and supabase/production.sql should already be installed.
3. Keep SUPABASE_DB_URL, the existing Google service account credentials, ADMIN_SESSION_SECRET, and CLIENT_ORIGIN configured on Render. Make sure the Google service account is a Viewer on all four workbooks in production-sources.mjs.
4. Commit source files only; never commit credentials, environment values, node_modules or browser profiles.

    git add server supabase tests write-agents-to-sheet.mjs ATMO-FEATURE-UPDATE.md
    git commit -m "Add store prompts, rep accounts and all-office leaderboard"
    git push origin main

   Render should deploy from the configured branch. If Auto Deploy is off, use Manual Deploy in Render.
5. Deploy the updated frontend to the existing Vercel project. Go to **Leaderboard → Update production now** as an admin to refresh all four office rosters and their weekly production.

## New functionality
- **Store Matchups**: trainer/admin can preview and apply explicit store assignment prompts, such as:
  - Assign Work Team 1 to Carnegie
  - Put Jane Example's team at Walmart Moon
  - Unassign Work Team 2
  - Assign unassigned teams by top 5 preferences and production
  - Assign highest production team to #5040
  Separate commands with newlines or semicolons. The parser supports defined instructions (not arbitrary AI conversation); ambiguous team/store names are rejected. Automatic assignments fill empty stores, prioritize higher-producing unassigned teams and member preferences, and keep existing assignments. Work team memberships are not changed. Apply rechecks the preview against current state.
- **My Top 5 Stores**: trainer/admin chooses any rep by office and name; regular reps edit their own preferences. Uses the existing Supabase preference table.
- **Registration**: a rep whose roster record lacks a production ID submits name, office, username and password. Trainer → Coaching → Account Requests verifies and approves the request. The account uses the existing stable roster key and role. Missing production IDs remain n/a, which cannot be used for ID login. Existing valid Rep ID sign-in is unchanged. Passwords are salted and hashed with scrypt; approval is required to prevent roster impersonation.
- **Roster**: startup synchronizes stored production for all offices and attempts an import if an office has never had a snapshot. The existing 8:30 AM and 9:00 AM Eastern import schedule is preserved. Imports preserve manually managed roster rows, add missing reps and report source failures without discarding successful snapshots. Ambiguous identities require manual review. Missing IDs use n/a.
- **Leaderboard**: all four offices ranked by weekly points (electric × 40 + gas × 18; weekly electric totals already include partials). Current and previous Sunday–Saturday weeks, office filter, name search, timestamps and missing-data indicator. A recorded zero remains zero and missing data is not ranked. Previous-week summary from the current log is used if the previous snapshot is unavailable and both totals exist. Updates from imports, Socket.IO and a 60-second polling fallback. Trainer/admin manual refresh imports production; rep refresh reads stored totals.

## Verification
Run node --experimental-test-module-mocks --test tests/*.test.mjs on Node 24. Tested with the four supplied production log samples and simulated imports. Live Google/Supabase credentials were not used. Check each office count and current/previous week timestamps after deployment.
