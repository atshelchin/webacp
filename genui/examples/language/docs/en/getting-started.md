---
title: Getting started
description: Sign in, connect your computer once, then learn by chatting with the coach.
order: 1
---

Language Studio runs its coach on **your own computer**. The app in your browser is a chat: you write, and the coach answers with text and with exercises that appear right in the conversation. The thinking is done by a coding agent on your computer, which also keeps your progress there. You sign in, connect the computer once, and start chatting.

## What you need

- [ ] A computer running macOS, Linux or Windows
- [ ] A coding agent that already works in your terminal: Claude Code, Codex or goose
- [ ] A current browser
- [ ] A wallet to sign in with

## 1. Sign in

Open [the app](/app/) and sign in with your wallet: one signature, with no gas and no transaction. There is no password and no email.

## 2. Connect your computer

Next, the app asks you to connect the computer with your agent. There are three ways.

**If that computer is already signed in to WebACP with the same wallet** (`webacp login`), it is listed under **Your computers**: choose **Use this computer** and you are done.

**If WebACP is already installed on the computer**, you can run `webacp link` there, choose **Scan a QR code** in the app and scan the code it shows (handy when the app is open on your phone). Press Enter in the terminal to confirm.

**Otherwise, use a pairing code.** Choose **Connect your computer** (when you are signed in, it sits behind **Add a computer another way**). The app shows a command with your pairing code; copy the one for your system into a terminal:

```sh
# macOS / Linux: install WebACP and pair
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh
```

```powershell
# Windows (PowerShell): install WebACP and pair
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex
```

```sh
# WebACP is already installed
webacp pair K7QM-2XPD
```

Your code is different from the one above, and it is valid only for a while (the app shows until when): always copy the command from the app.

The command installs `webacp` if needed and asks you to approve in the terminal. Then the app says **Paired with …** and shows a **six-digit check code**: your terminal shows the same six digits. Matching codes mean nobody swapped the keys between your browser and your computer. If they differ, open **Settings → Advanced → Forget this computer** and pair again.

> Only approve requests you started yourself, from a site you recognise.

## 3. Chat with the coach

The empty conversation greets you with a few suggestions. Pick one, or just write.

- **The first time**, the coach asks which language you want to learn, your level and your goal in one short form, then gives you a three-question placement check.
- **Exercises appear in the conversation**: cards, text fields, buttons and a progress bar. Answer in them or type in the message box; simple checks, like revealing a hint, happen instantly in the page.
- **Before it runs a command or changes a file** on your computer, the coach asks you in the conversation.

## One lesson, one conversation

A lesson ends with a summary and a **Next lesson** button, which starts a new conversation. You do not lose anything: the coach keeps your progress in this app's folder on your computer, not in the chat history:

- `data/profile.json`: language, level, goal, minutes per day, native language
- `data/words.jsonl`: your words, with the date each one comes back for review
- `data/sessions.jsonl`: a log of your lessons

It writes after each step, so closing the page mid-lesson loses nothing. Earlier conversations stay in the sidebar.

## After connecting

- Reloading or reopening the app connects straight away; you do not connect again.
- If your computer is asleep or offline, the header says **Your computer is offline**. Run `webacp up` on it (or `webacp service install` to keep it available) and the app reconnects by itself.
- The sidebar switches between computers or adds another one.

Next, see [how a lesson works](./how-it-works.md), or read about [privacy and security](./privacy-security.md).
