---
title: How it works
description: What happens between the page, your computer and the coach during a Language Studio session.
order: 2
---

Language Studio is three parts working together. None of them is a server that stores your lessons.

| Part | Where it runs | What it does |
| --- | --- | --- |
| The page | Your browser | Shows the lessons and checks simple answers instantly |
| WebACP | Your computer | Connects the page to your agent over an encrypted channel |
| Your agent | Your computer | Plans each session, judges free answers, keeps your files |

## A session, step by step

1. **Warm-up.** The words that are due today, one card each: you type the answer, then check it.
2. **Input.** A short dialogue or text on your focus, a step above your level, with three to five key words explained.
3. **Output.** Three to five tasks, one per screen: translate, answer a question, retell, fill a gap. A progress bar shows how far you are.
4. **Wrap-up.** What you got right, the new words, the minutes spent, and the words that come back tomorrow.

## Interfaces instead of walls of text

The coach does not answer with long messages. It describes a screen — a card, a text field, a button, a progress bar — and the page draws it right in the conversation. The page checks every description before it shows anything: the agent decides *what* to show, but it cannot run code in the page.

Some answers need no agent at all. Revealing a hint or checking a multiple-choice answer happens instantly in your browser. Free answers, such as a translation or a retelling, go to the coach, which replies with:

- what you got right,
- the corrected sentence,
- at most one grammar note.

## Spaced review

Every word sits in one of five boxes. A right answer moves it up a box, a miss sends it back to box 1. The box sets when you see the word again:

| Box | 1 | 2 | 3 | 4 | 5 |
| --- | :-: | :-: | :-: | :-: | :-: |
| Days until the next review | 1 | 2 | 4 | 8 | 16 |

In other words, a word in box $b$ comes back after $2^{b-1}$ days.

## Your files

The coach keeps everything in this app's folder on your computer and writes after every step, so closing the page loses nothing:

```text
data/
  profile.json     language, level, goal, minutes per day, native language
  words.jsonl      one word per line, with its box and next review date
  sessions.jsonl   date, minutes, tasks, correct answers, new words
```

A line of `words.jsonl` looks like this:

```json
{"word": "die Rechnung", "meaning": "the bill", "example": "Die Rechnung, bitte.", "box": 2, "due": "2026-12-12", "misses": 1}
```

They are plain text files: you can open them, back them up or delete them whenever you like.
