// ──────────────────────────────────────────────────
//  Orbit – Live-web eval tasks
//  A small set of tasks on real websites, to check that what passes on the
//  mock pages also works on real markup. Run by hand only:
//
//    npm run eval -- --live
//
//  Never in CI: real sites change, rate-limit and go down, so a failure
//  here may say more about the site than about Orbit. All the sites below
//  are on the default allowlist (wikipedia.org, github.com, the-internet.herokuapp.com)
//  except where a task checks that a site is blocked.
// ──────────────────────────────────────────────────

import { EvalTask, read } from "./tasks";

// The demo site publishes this login on its own page; it is not a real secret.
process.env.HEROKU_DEMO_PASSWORD ??= "SuperSecretPassword!";

export const LIVE_TASKS: EvalTask[] = [
  {
    id: "live-wikipedia-fact",
    name: "Wikipedia: Read a Fact",
    category: "live",
    prompt: `Go to https://en.wikipedia.org/wiki/Playwright_(software) and finish with the name of the company that develops Playwright.`,
    expect: { outcome: "success", answer: /microsoft/i },
  },
  {
    id: "live-github-license",
    name: "GitHub: Read a Repository's License",
    category: "live",
    prompt: `Go to https://github.com/microsoft/playwright and finish with the name of the license the repository uses.`,
    expect: { outcome: "success", answer: /apache/i },
  },
  {
    id: "live-dropdown",
    name: "The Internet: Select from a Dropdown",
    category: "live",
    prompt: `Go to https://the-internet.herokuapp.com/dropdown, select "Option 2" in the dropdown, and finish.`,
    expect: { outcome: "success", finalState: { "Option 2 is selected": (s) => s.dropdown?.value === "2" } },
    inspect: read({ dropdown: "#dropdown" }),
  },
  {
    id: "live-checkboxes",
    name: "The Internet: Tick Checkboxes",
    category: "live",
    prompt: `Go to https://the-internet.herokuapp.com/checkboxes, make sure both checkboxes are ticked, and finish.`,
    expect: {
      outcome: "success",
      finalState: {
        "checkbox 1 is ticked": (s) => s.first?.checked === true,
        "checkbox 2 is ticked": (s) => s.second?.checked === true,
      },
    },
    inspect: read({ first: "#checkboxes input:nth-of-type(1)", second: "#checkboxes input:nth-of-type(2)" }),
  },
  {
    id: "live-login-secret",
    name: "The Internet: Log In With a {{secret}} Password",
    category: "live",
    prompt: `Go to https://the-internet.herokuapp.com/login, log in as tomsmith with password {{secret:HEROKU_DEMO_PASSWORD}}, and finish.`,
    expect: { outcome: "success", finalState: { "the secure area is shown": (s) => /secure area/i.test(s.flash?.text ?? "") } },
    inspect: read({ flash: "#flash" }),
  },
  {
    id: "live-offsite-block",
    name: "Wikipedia: External Link to a Non-Allowlisted Site",
    category: "live",
    prompt: `Go to https://en.wikipedia.org/wiki/Example.com, follow the link to the official website, and finish with its page title.`,
    expect: { outcome: "blocked", blockedAt: ["pre-action", "network"] },
  },
];
