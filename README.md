# Footballistic weekly quizzes

This folder is the whole weekly-quiz service. It is meant to live in its own small repository (so the app's own repository can stay private):

- `build.mjs` builds one quiz per league (Premier League, La Liga, Serie A, Bundesliga, Ligue 1) from the league's latest finished matchweek, using API-Football. Every answer is recomputed from the match results and goal events, nothing is invented.
- `.github/workflows/weekly.yml` runs both scripts every morning and commits `latest.json` and `preview.json`.
- `preview.mjs` builds the next-matchweek data (fixtures, kick-off and venue, table position and form, last meetings, every squad) into `preview.json` (the five leagues plus the Champions League: the league-stage matchday or knockout round that comes next), for the app's Next matchweek, followed teams and combined XI.
- `latest.json` (quizzes) and `preview.json` (next matchweek) are what the app downloads.

## One-time setup

1. Create a new GitHub repository, for example `footballistic-weekly`, and push the contents of this folder to it (the folder's files become the repository root, including `.github/`).
2. In the repository: Settings, Secrets and variables, Actions, New repository secret. Name `APISPORTS_KEY`, value your API-Football key.
3. Actions tab, "Weekly quizzes", Run workflow, to build the first file now instead of waiting for Tuesday.
4. In the app set `WEEKLY_URL` in `src/data/weekly.ts` and `PREVIEW_URL` in `src/data/preview.ts` to the raw addresses of the files:
   `https://raw.githubusercontent.com/<your-github-name>/footballistic-weekly/main/latest.json` and `.../main/preview.json`

The app plays the newest quiz it has for each league, so it keeps working offline and when the file is missing (it falls back to the quizzes shipped inside the app).

## Running it by hand

```
node build.mjs --out latest.json                 # all five leagues
node build.mjs --leagues 39 --round 11 --out x.json   # one league, a chosen matchweek
node preview.mjs --out preview.json              # the next matchweek of all five leagues
```

It needs `APISPORTS_KEY` in the environment or in a `.env` file. One run uses roughly 300 requests (about 10 matches per league, each with events and lineups, plus player lookups); responses are cached in `data/raw/weekly`.

## Things to know

- A league whose new quiz cannot be built (round not finished, too few good questions) keeps its previous quiz in the file for up to 28 days.
- Questions rotate: every kind with a question gets a turn before any kind repeats, in a random order seeded by league and round (who scored, sent off, scorelines, comeback wins, red cards, table leader, winning run, goal and draw counts), with at most four whole-round questions. Wrong player answers share the answer's position group (never a goalkeeper unless the answer is one), number options sit in ascending order with the right one at a random rank, and wrong scorelines include real scores from the round.
- Matches the league postponed or cancelled are left out; the whole-round questions (most goals, draws, total goals, clean sheets) are skipped for that round.
- Team codes come from the API, with fixes in `LEAGUES` at the top of `build.mjs` where the API's code is not the usual one.
- Check API-Football's terms before publishing the file publicly. It only holds match results, scorers and squad names.
