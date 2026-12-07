# How to write this app's business documents

These documents describe how this app's work is done: its constraints. Every agent that works here reads them, and they change only as this guide says. Start small; add to this guide when real use shows it falls short.

## The files

- `README.md`: what this is. Who it is for, what it solves, and **what it does not do**: the limits matter as much as the features.
- `concepts.md`: the words of the domain, one line each. Every document uses these words and no others for these things.
- `rules.md`: what must be exact. Each rule has a number (R1, R2, …) and can be judged right or wrong: "When …, … must …", a table, or a state diagram. No "if possible", "reasonably", "as appropriate".
- `examples/`: one file per case: the situation, what happens, what must come out. Each rule has at least one example, better one that holds and one that must be refused. A rule without an example is not finished.
- `experience.md`: taste: tone, style, how the app should feel to use.
- `CHANGES.md`: one entry per change: date, what changed, why, and the evidence (a goal's attempt, a conversation, data).

## When a rule and an example disagree

The example wins: it is concrete. Fix the rule (by a proposal, below).

## Checking (done when a conversation is gone over)

- rules without an example;
- rules with vague words;
- examples that contradict a rule;
- words not in `concepts.md`;
- data in `data/` that breaks a rule.

What is found becomes a proposal.

## Changing

Rules, examples, limits (`README.md`) and plans are the person's commitments: agents do not change them on their own. They write a proposal in `proposals/` (see its README.md); the person approves, edits or declines it; an agent then applies an approved one and records it in `CHANGES.md`. After a change every earlier example must still hold, unless the proposal retires it by name.

## This guide

It starts small and grows from real use, the same way: when working here shows it falls short (a case it does not cover, a rule of it that gets in the way, a check it lacks), an agent proposes a change to this file, and the person decides.
