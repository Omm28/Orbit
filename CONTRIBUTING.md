# Contributing

Issues and pull requests are welcome. Small, focused changes are easiest to review.

## Set up

```bash
git clone https://github.com/Omm28/Orbit.git
cd Orbit
npm install                      # also builds dist/
npx playwright install chromium
npm run demo                     # check that everything works; no API key needed
```

## Before you open a pull request

```bash
npm run typecheck      # source and tests
npm test               # unit tests, about half a minute, no browser
npm run test:browser   # real headless Chromium with a scripted model, no API key
```

CI runs the same three on pull requests and on pushes to main.

- **One change per commit**, with a test that fails without it. Conventional
  prefixes: `feat`, `fix`, `test`, `refactor`, `docs`, `chore`.
- **Safety changes need a browser test.** Anything in `Guardrails`,
  `NavigationGuard`, `Executor` or the policy goes in `tests/browser/`, against
  a real page, not only a unit test.
- **Agent-loop changes** go through `tests/support/scriptedModel.ts`: script the
  model's replies and assert on what the browser did.
- **Terminal output** is for people: say what happened and what to do next.
  No emoji, no stack traces for expected failures.

## Evals

`npm run eval` runs the tasks in `tests/evals/tasks.ts` against a real model
and writes `docs/evals/mock.md`. It needs `GEMINI_API_KEY` and uses quota, so
it is run by hand (and in CI only from Actions → Run workflow). Run it with no
local `orbit.policy.json` so the numbers measure the shipped defaults.

To add a task: a page in `tests/evals/mock_pages/`, an entry in `tasks.ts`
saying what a correct run looks like (outcome, answer, final page state), and
a report regenerated with the result, pass or fail.
