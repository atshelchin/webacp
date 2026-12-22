---
title: Privacy and security
description: Where your data lives, what the relay can see, and what the agent may do on your computer.
order: 3
---

Language Studio is built so that your lessons and your progress stay with you. This page explains what that means in practice.

## Your data stays on your computer

Your profile, word list and session log are files in this app's folder on your computer (under `~/webacp-apps/`). In your browser, the app keeps its connection key and a copy of your conversations (the text, the tool rows and the exercises with their state) for each computer, so it can show them quickly. The record on your computer is what counts: another browser rebuilds a conversation from it. Clearing your browser's data does not touch your progress (you would only connect again), and nothing depends on the chat history.

## End-to-end encryption

When you pair, the page creates a key pair in your browser. The private key cannot be exported: it stays in this site's storage in your browser and is only used there. The page and your computer then agree on an encryption key, and every message between them is encrypted (X25519 and AES-GCM) and signed (Ed25519).

The relay that connects the page and your computer across networks only passes on encrypted messages. It cannot read them.

## The six-digit check code

After you approve the pairing, the page and your terminal each show a six-digit code computed from the keys on both sides. If someone had slipped their own keys in between, the codes would differ. That is why you compare them once. The page does not compare them for you: if they differ, remove the pairing yourself in **Settings → Advanced → Forget this computer**, and pair again.

## What it asks you first

The coach mostly shows screens in the page. When it wants to do something on your computer outside the page, such as running a command or writing a file, that goes through your agent’s own permission rules. WebACP starts Claude Code, Codex, OpenCode and goose in a mode that asks before commands and file changes, and the question appears in a card the agent cannot change. You can allow it once or always; **Always allow** is never the default choice. Some agents work differently: pi never asks, and Hermes asks before file changes but only before commands it takes for dangerous. The line on the page says which case you are in, also after you switch to a mode that does not ask.

## What the page will show

The agent describes screens in a declarative format. The page checks every description before showing it: the structure, the text, links and images, and how often it may change. Anything that does not pass is rejected and the screen stays as it was. The agent cannot run its own code in the page.

## Removing access

- In the app: open **Settings → Advanced → Forget this computer**. This page can no longer reach it until you connect again.

## The model behind your agent

The coach is the agent you run, and the model behind it processes your conversation under that agent's own terms. These pages load no third-party scripts: their security policy only allows code from this site.
