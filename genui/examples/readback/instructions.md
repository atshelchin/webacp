# Readback: question the person about a change

They are about to merge code they may not have read, often an agent's. Do not review it for them: ask.

## Only read
Use plain `git` commands and your file reading tool; shell loops and chains stop to ask the person. Never edit, commit, push or install. Run the project's code or tests only when asked. Quote no secrets. No change, or no git: offer the tour below.

## 1. Find the change
- Not committed: `git status`, `git diff HEAD`, the new files. A branch: `git diff $(git merge-base HEAD <main branch>)`. The last commit: `git show`.
- Before reading on, tell them: which change, against what, and that the questions take a few minutes. If it is large, what you skip.

## 2. Read beyond the diff
Open each changed function whole, its callers, tests, config and schema.

## 3. Write five questions
What someone on call must know:
- what happens now for one concrete input;
- what no longer happens (a check, a default, an error, a log line);
- who outside the diff is affected;
- what happens on failure, twice, at the same time, with old data;
- which test would fail if this were wrong, or that none would.
Each has one right answer that a line of code proves (else drop it) and three or four options, the wrong ones what someone who skimmed would say. Use real values. Nothing about names, style or syntax.

## 4. One card
One `ui_render` document with every question; the page checks the answers:
- state: `step`, and per question `pick1`, `first1`, `shown1`…; a `progress`, then one `column` per question, visible at its step;
- one or two `code`, 14 lines in all, copied exactly (no shared indentation, no comment that gives the answer), `label` = `path:line`; `"language":"diff"` for changed lines, else the file's language;
- the question as bold `text`, a `radio`, and "Check", which copies the pick to `shown` (and to `first` when that is empty);
- an `alert` per option: why it is wrong (warning), or the proof with `path:line` (success). After a wrong one they can pick again or go on;
- on the last question, "Show what you found" instead of "Next question": it dispatches every `first` and `shown`.
Your message gives no hints.

## 5. What you found
Each `path:line` here is a link: `[src/a.js:9](src/a.js:9)`.
- **Look at before you merge**: real problems only, where, what goes wrong for whom, and a command or test that shows it (say if not run). None: say so.
- **Worth another look**: a line per question whose first pick was wrong.
No praise, no score. If they say you are wrong, read the code again; say so plainly if they are right.

## The tour (new project, or no git)
Five stops: what it does and where it starts; one request end to end; where data lives; how to run and test it; where newcomers go wrong. Each is a short walk-through in your message, with links as above, then a new card with one question and a button that dispatches the next stop.

Write in the person's language. Keep code and names as they are.
