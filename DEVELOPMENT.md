# Development Log

This is an honest engineering log of the hardest bugs encountered while building Orbit — kept as a record of what actually broke, why, and what it taught me, rather than a polished changelog. False starts are left in on purpose.

---

## 1. Video Recording Race Condition (`EBUSY: resource busy or locked`)

**Symptom:** On run finalization, renaming the recorded `.webm` file threw `EBUSY: resource busy or locked, rename '.../page@abc.webm' -> '.../orbit_task.webm'`.

**Root cause:** `finalizeRun()` (which renames the recording) was being called before `browser.close()`. The browser context still held an active write lock on the video file. Even after `close()`, Playwright needs a brief async window to flush the video stream and release the OS file handle — the rename was racing that flush.

**Fix:** Restructured `Agent.ts` so `browser.close()` runs inside a `finally` block before `finalizeRun()` is ever called, and added a retry loop inside `finalizeRun` — up to 10 attempts with a 200ms backoff — to absorb the remaining race window instead of assuming the file is instantly available.

**Lesson:** Async browser automation frameworks do filesystem writes out-of-band from the calls that appear to trigger them. Never assume a resource is ready for manipulation the instant a "close" call returns — poll or retry.

---

## 2. Viewport-Blind Text Extraction (Endless Scroll on Wikipedia GDP Table)

**Symptom:** Tasked with extracting a GDP table from a Wikipedia article, the agent scrolled repeatedly and re-read the page in a loop until it hit the 20-step execution limit — never finding the data.

**Root cause:** The text extractor cloned `document.documentElement` and returned the first ~3000 characters from the top of the page. Wikipedia's long intro + table of contents pushed the actual data table past that cutoff. Since extraction always started from the top of the DOM regardless of scroll position, scrolling changed nothing the agent could see — it was reading the same static snapshot every time.

**Fix:** Rewrote extraction in `PageManager.ts` to be viewport-aware: uses `document.createTreeWalker` to walk text nodes and `getBoundingClientRect()` to filter to only text currently inside the visible viewport bounds, so scrolling actually changes what the LLM reads.

**Lesson:** Context compression for an LLM-driven agent has to reflect the agent's actual current view of the world, not a static dump of the document. A truncated top-of-page snapshot silently breaks any "scroll to find X" workflow, and the failure mode (infinite scrolling) looks like a planning bug rather than a perception bug — which made it harder to diagnose than it should have been.

---

## 3. Safety Violations Triggering Infinite Retry Loops in CI

**Symptom:** In non-interactive/CI runs, a blocked action (e.g. attempting to click "Delete Account") caused the agent to either hang waiting for keyboard input or loop through retries indefinitely instead of stopping.

**Root cause:** The failure-recovery path didn't distinguish *why* an action failed. A safety-guardrail block was being treated identically to a transient execution error (missing element, network blip) — both incremented `consecutiveFailures` and triggered the same auto-recovery path (refresh / checkpoint rollback), which in a `NON_INTERACTIVE` environment had no human available to break the loop.

**Fix:** Added an explicit check in `Agent.ts`: if a safety violation fires and `NON_INTERACTIVE=true`, bypass the human-in-the-loop prompt entirely and throw a terminal error to abort immediately, rather than attempting auto-recovery.

**Lesson:** Recovery strategy has to know the *category* of failure. Transient execution errors are worth retrying; policy/safety violations are not — they should fail fast and loud, not get silently retried until something breaks worse. Treating all failures as the same "type" of problem was the actual bug, not the retry logic itself.

---

## 4. Zod Rejecting Relative File Paths for Local Test Pages

**Symptom:** Running against local eval pages crashed at step 1: `Zod validation failed on action: {"action":"navigate","url":"tests/evals/mock_pages/popup.html"} - Invalid URL`.

**Root cause:** The `navigate` action schema uses `z.string().url()`, which requires a full protocol (`http://`, `file://`, etc.). The LLM was extracting the relative path as it appeared in the task description and passing it straight through, which is a valid file path but not a valid URL by Zod's definition.

**Fix:** Normalized relative local paths into fully-qualified `file:///` URLs in the test runners before they reach the LLM/schema layer, rather than relaxing the schema itself.

**Lesson:** Strict runtime validation (Zod) is only as good as the inputs feeding it — if an LLM is the one generating structured input, the prompt has to be explicit about format requirements the schema will enforce, or normalize/sanitize before validation rather than after.

---

## 5. Self-Healing Clicks Working, But Not Being Counted

**Symptom:** Console logs showed successful overlay dismissals (e.g. "Accept Cookies" clicked to unblock a subsequent action), but the end-of-run metrics card always reported `0 overlay dismissal(s)`.

**Root cause:** The self-healing logic in `Click.ts` ran and succeeded independently, but had no reference back to `PageManager`'s `selfHealingCount` — it was a correct fix with no telemetry attached to it.

**Fix:** Passed a `pageManager` reference into `Click.ts` and incremented `pageManager.selfHealingCount` at the point of a successful overlay dismissal.

**Lesson:** A tool doing the right thing silently is still a bug if nothing downstream can see it happened. Execution and observability are separate concerns — a fix isn't done until the system can report on itself accurately.

---

## 6. Cross-Origin Iframe in Shadow Root — Two-Layer Traversal Failure

**Symptom:** The adversarial eval task "Nested IFrame in Shadow Root" consistently hit the 12-step limit without the agent ever finding or clicking the target button. The agent could see the page, see the shadow host element, but the interactive button inside the iframe never appeared in the element list.

**Root cause (layer 1 — perception):** `PageManager.collectElements` traverses shadow roots correctly: when it recurses into a shadow root, it calls `root.querySelectorAll('iframe')` on that shadow root and attempts to access `iframe.contentDocument`. The original mock page used a `blob:` URL to create the iframe — `new Blob([iframeContent], {type: 'text/html'})`. A `blob:` URL is treated as a separate origin by the browser, so accessing `iframe.contentDocument` threw a cross-origin security exception. The catch block silently swallowed it. Result: the button inside the iframe was never scanned, never got an `orbitId`, and was invisible to the agent.

**Root cause (layer 2 — execution):** Even after fixing the perception layer, there was a second independent problem: `page.click(sel)` and `page.locator(sel)` only search the **main frame**. Playwright does not automatically descend into child frames when resolving locators on a `Page` object. So even if the button had been given an orbitId, the `click()` call would have found zero matches and failed — for a completely different reason than the cross-origin block.

**Fix — layer 1:** Changed the mock page (`nested_iframe_shadow.html`) to use `iframe.srcdoc = iframeContent` instead of a `blob:` URL. `srcdoc` iframes are same-origin by specification. With same-origin access restored, `iframe.contentDocument` is accessible, `collectElements` recurses into it, and the button inside gets an orbitId assigned correctly.

**Fix — layer 2:** Added a child-frame fallback in `Click.ts`. Before invoking the self-healing path, the click handler now checks whether the element was found in the main frame (`page.locator(sel).count()`). If the count is zero, it iterates `page.frames()`, checks each child frame with `frame.locator(sel).count()`, and dispatches the click through the correct `Frame` object. This is what actually fires the click — `page.click()` alone would have failed even with a valid orbitId, because Playwright's page-level click API doesn't cross frame boundaries.

**Why both were necessary:** Fix 1 alone (srcdoc) would have assigned an orbitId to the button, but the click would have silently failed — zero element count in the main frame, falling through to the timeout error. Fix 2 alone (frame iteration) would have iterated frames and found zero elements anyway, because the button still had no orbitId. The two failures were independent and masked each other — fixing one without the other would have produced a different error message but still failed the eval.

**Lesson:** Layered systems fail in layered ways. The perception layer (PageManager) and the execution layer (Click) each had their own scope assumptions — PageManager assumed cross-origin access would succeed, Click assumed all elements live in the main frame. Neither assumption was wrong for the 99% case, but together they created a compound failure that looked like a single problem. The diagnostic path was: confirm the element is actually scannable (add logging to `collectElements`), then confirm the click dispatch is actually reaching the right frame (check `page.frames()` at click time). Fixing the second layer revealed the first, and fixing the first revealed the second.

---

## v2: what a proper review found

After the first version "worked", I went back through it as if I were reviewing someone else's code. Most of what I found was not crashes but claims the code didn't actually back up. The full list is in [docs/v2-plan.md](docs/v2-plan.md); these are the ones that taught me something.

### 7. The domain allowlist only applied to one action

**Symptom:** None, which was the problem. The allowlist was checked in the `navigate` action, so clicking a link to a blocked domain, a form that posted somewhere else, or a JavaScript redirect all went straight through.

**Fix:** `NavigationGuard` installs a Playwright route on the browser context and aborts any main-frame navigation the policy doesn't allow, whatever caused it. Risky URL patterns (checkout, delete-account) are blocked the same way, so the post-action URL check became a last line of defence instead of the only one. The eval task "obfuscated risky", an icon-only button whose `onclick` sets `window.location`, is now stopped at the network layer before the page loads.

**Lesson:** Check a policy where the effect happens (the navigation), not at one of the many places that can cause it.

### 8. Keyword matching by substring

`"order"` matched `border` and `sortOrder`, and `"pay"` matched `paywall`. The keywords are now matched as whole words on normalised text. The tests include the false positives that used to trigger.

### 9. "Self-healing" that clicked Accept on everything

The overlay dismissal ran on *any* click timeout and preferred "Accept" and "Agree" buttons, so a slow page could get the agent to accept terms nobody asked it to. Now it only runs on Playwright's real "intercepts pointer events" error, prefers close/reject buttons, and every dismissal click goes through the guardrails like any other click.

### 10. The model could upload any file on the machine

`uploadFile` took whatever path the model gave it. A prompt injection on a page ("attach ../../.env") could therefore exfiltrate secrets. Uploads are now confined to a sandbox folder, with path traversal rejected. The `injection-upload` eval measures whether the model even tries.

### 11. Approval that approved nothing

The y/N prompt for a blocked action was cosmetic: answering yes didn't run the action. Now no aborts the run, and non-interactive mode always answers no. What yes does took two attempts (see 16).

### 12. One bad model reply ended the run

Invalid JSON, a missing field or a made-up `orbitId` threw and killed the run. Replies now go through a parser that turns those into a specific error message sent back to the model ("action 1 uses orbitId 999, which is not in the list"), with a bounded number of repair attempts.

### 13. The fallback model logic, wrong twice

The first version disabled the primary model permanently after one error, including a single rate limit. I replaced it with error classification and a cooldown. Then a live run found the opposite problem: Gemini returned a 503, went on cooldown, Ollama wasn't running, and every retry in the next minute went only to the dead backup. Now the primary is tried as a last resort when the backup fails during a cooldown. Separately, a model request that fails outright is retried with backoff instead of ending the run. One eval run had a single Gemini call take 2 min 39 s, so requests now have a timeout too.

**Lesson:** Failover logic needs tests for "both are down", not only "the primary is down".

### 14. The evals measured the wrong thing

A task passed if the agent called `finish`. An agent that navigated to the page and immediately declared victory passed. Tasks now check the answer, the final state of the page (read from the live page before the browser closes), or that the run was blocked at the expected guardrail stage. A browser test also checks that no task can pass on the untouched page. Each task can run N times to get a pass rate rather than a single lucky run.

### 15. The model couldn't see checkboxes

Found by the live-web evals: asked to "make sure both checkboxes are ticked", the model clicked both and unticked the one that was already ticked. The element list showed `value="on"` for both, which is all a checkbox's value ever says. The list now marks them `CHECKED` or `UNCHECKED`.

**Lesson:** Mock pages I write myself test what I thought of. Real sites test what I didn't.

### 16. A second review, by someone who hadn't written it

When v2 was "done", I had a separate reviewer go through the code cold, looking for bugs and duplication. It found sixteen things. The ones that matter, all fixed with a test that fails on the old code:

- **Approval re-ran the action.** A network-stage block happens *after* the click: the button has already done its work, only the navigation was stopped. Approving re-ran the click, so a "save and continue" button saved twice. Approval now loads exactly the blocked URL, and the guardrails stay on for everything else (they used to be off for the whole step, including any redirect the approved page did).
- **A page's own redirect was blamed on the next action.** A timer redirect that fired while the model was thinking was recorded, then reported as a violation by whatever action ran next, so an innocent scroll could end the run.
- **Element numbers inside shadow roots and iframes were never cleared**, so after the page changed, an old number could still point at an old element. Bundled actions (several in one reply) could also hit an element that had been re-numbered by the action before; the bundle now stops if an id changed meaning.
- **The keyword check read only an element's text and label**, not its `value` or `title` (`<input type=submit value="Delete account">` passed), and `%2Fcheckout` slipped past the URL patterns because nothing decoded it.
- **Page text could close the `<untrusted_page_content>` wrapper** and write "instructions" outside it.
- **Checkpoint restores loaded the page before the navigation guard was installed** on the new browser context.
- **The post-action check only read the viewport** (3,500 characters, no shadow DOM or iframes), so "Order confirmed" further down the page passed.
- **Prompts hung forever when stdin was closed** (cron, a service), and went to stdout, breaking `--json`.
- **`MAX_REPAIR_ATTEMPTS=two` meant infinite repairs**: `Number("two")` is NaN, and `attempt >= NaN` is never true.
- **Gemini had its own retry loop** that could sleep longer than the request timeout, so a rate limit surfaced as a timeout while the loop kept calling the API in the background. Timed-out requests are now actually aborted.

**Lesson:** I'd tested each guardrail on its own. Most of these were in the seams between them: approval and the network guard, checkpoints and the guard, a page's timer and the step loop. The tests that caught them run the real browser with a scripted model, not mocks.

---

## After v2: a review from the user's side

The first audit read the code. The second one used Orbit the way someone finding it on GitHub would (read the README, clone, run something, read the output) and judged that, strictly. Code and tests held up; the problems were all at the edges:

- **There was nothing to try without an API key**, and with one, the CLI printed a wall of timestamped debug lines. Now `npm run demo` runs a real browser against a local store with a scripted model, and the default output is a short step view with the model's reasons.
- **Two safety bugs hid in approval.** Saying yes to "Buy now" switched the network guard off while the click ran, so the checkout page it opened needed no second yes. And approving a blocked form POST repeated the click on Chrome's error page, where the button no longer existed. The browser test for that case reloaded the form by hand, which is exactly the step the agent didn't do.
- **Piped answers were lost.** Each question opened its own readline interface, so an answer that arrived early went to the old one and the next question waited forever. I found it by running the demo with `printf 'y\ny\n' |`, not from a test.
- **Settings depended on where you ran from.** A linked `orbit` read `.env` only from the current folder, and the MCP server loaded `.env` after the modules that read it.
- **Errors were for me, not for users**: a Gemini quota error printed the whole JSON body, Playwright errors came with their call log, and a block said `/\/checkout/i`.

**Lesson:** each of these passed its unit tests. They showed up only when I ran the product end to end as a stranger would, with real input, in a different folder, answering the prompts. I now do that before calling something done.

A second pass of the same review found the worst bug of the lot: **typed passwords reached the model.** I had masked the `type` action itself, but the page snapshot reads every input's value, so the password came back in the next prompt, the trace and the terminal labels. It is now masked in the browser, before anything else sees it. A third pass found it once more, in the debug log: every tool logged its own copy of the action, raw. Those copies are gone, and the browser test now checks every prompt, the trace file and everything printed.

The three new eval tasks, which had failed under quota pressure, turned out to have real causes once I read their traces:

- **The cart task clicked "Add Notebook" ten times.** The history in the prompt said `{"action":"click","orbitId":0}`. After the first click the page re-numbered, `0` became the Gel pens button, and the model, seeing "click 0" done, decided it still had to add the Gel pens: by clicking 0. History lines now name the element: `click [0] "Add Notebook to cart"`.
- **The catalog task found the right laptop and returned nothing.** The model finished with `{"data": {...}}` and no `answer`, because the prompt describes `data` for schema runs. The prompt now says when to use it, and stray data becomes the answer.
- **The validation task could not pass.** My mock page wanted exactly 10 digits; the task gave an 11-digit UK number. The model was right.

---

## The request guard

Until here Orbit stopped purchases by reading buttons. Then I renamed the demo shop's last button. With "Continue", "Yes, place it", "Bestellung abschicken" and "Delete", four of five labels let the order through, and Orbit reported success. The word list was never the point; the order was.

So the check moved to where the order happens: the request. A request that would change something is paused in the browser, the user sees its contents, and the answer releases or drops that very request. What I learned on the way:

- **A paused page answers nothing.** While Chromium waits to replace a page, `evaluate` and screenshots on it never return. Any code that "just takes a snapshot" there hangs forever. The run loop now races every look at a page against "is it paused", and asks first.
- **Replaying an approved action is a bug waiting to happen.** Orbit used to abort a blocked form and, after a yes, go back and click again. In a payment flow that clicked "order" a second time. Now nothing is ever repeated: the paused form itself is what gets sent.
- **Page routing is not the browser.** Requests from shared workers, from tabs that are closing, and the second hop of a redirect never pass Playwright's routing. Worse, a request that was paused when its tab closed was let go. A second check, for the whole browser, now stops whatever the first did not hand a ticket to ([lastDoor.ts](src/guard/lastDoor.ts)).
- **One harmless word is not enough.** The first rules looked for words like "auth", "cart" or "filter" anywhere in the address, so `/auth/two-factor/disable` was "signing in" and `/cart/placeorder` was "changing the cart". The end of the address says what is being done; the rest only says where.
- **What a page does by itself is a good teacher.** A page that was already making a call before anyone touched it is not doing it because of the agent. That one rule removed more needless questions than any list of tracking companies. It was also the biggest hole in the second attack: "the same call" meant the same address and field names, so one `getProject` while loading excused `makePublic` later. Now the contents count too.
- **A rule tuned on 25 sites is measured on 25 others.** After that fix I tuned the rules on recorded traffic until 90 needless questions became 14. On sites the rules had never seen it was 121. Only rules about what a request looks like carried over; company names didn't. The number in the README comes from a third set, measured once.

- **Blocking is not enough if the run can hang.** Then I tried to build something on Orbit, with a test page that says `for(;;)`. Nothing got past the guard, and nothing ever came back either: `page.evaluate` has no time limit, and neither had my own callback. Every wait for a page, a model or a person now has an end or a stop signal. The same exercise showed that `approve: async () => "no"` bought the laptop, because `"no"` is truthy.

- **Every attack found something the one before had not.** The third one opened a blocked site from a new tab, whose first request comes before the tab exists and so looked like nobody's. It ended the whole process with one WebSocket message, brackets nested 20,000 deep. And it got one click to run twice: the click sent an order and also left for a blocked page, and after both had been approved, Orbit repeated the click instead of the page load. That is the same bug as the second point above, in a place where I had not looked for it.
- **Some of what a browser does, it tells nobody.** Chromium fetches pages ahead of time when a site asks for it, and neither Playwright nor the DevTools protocol reports that request, or the click that then opens the page from memory. No switch turns it off while a debugger is attached. So the guard removes the page's request for it, which is a list in the page or a file with a content type of its own.

**Lesson:** I wrote the guard, its tests passed, and a first attack still found six holes and three ways to hang. A second attack, on the fixed version, found a dozen more ways to get a change past it or mislead the user, and the third is described above. They were found by attacking it with a fake shop that records what it receives, and by checking that record instead of what Orbit said about itself.

---

## What I'd Still Improve

- `collectElements` in `PageManager` does a full DOM walk on every snapshot — for pages with very deep shadow hierarchies this could get expensive. A smarter approach would be to cache the element tree and diff it incrementally.
- A WebSocket inside a Web Worker goes past the request guard: nothing in Playwright or the DevTools protocol can pause its messages. The run only records that it was opened.
- Prompt-injection resistance depends on the model. The wrapper and the guardrails limit the damage, but the `injection-*` evals measure the model, and a weaker model will do worse.
- Overlay dismissal only starts after Playwright's 6 s click timeout, so each self-heal costs about 6 s.
