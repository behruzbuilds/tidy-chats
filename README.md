# tidy-chats

**A Claude Code plugin that names your chats after the real work, saves unfinished work before the context runs out, and archives old sessions only when you agree.**

![Left: a list of chats called "continue", "push it" and "can you check this". Right: the same chats named "Shop: checkout page redesign" and "Thesis: survey results", with one saved to HANDOFF.md.](assets/before-after.png)

[O‘zbekcha](README.uz.md) · [हिन्दी](README.hi.md)

## Install

In Claude Code:

```text
/plugin marketplace add behruzbuilds/tidy-chats
/plugin install tidy-chats@tidy-chats
```

Then open a new chat and say **"tidy up my chats"**. You need [Node.js](https://nodejs.org) 18 or newer. Git is optional.

## What it does

1. **Finds** the chats that are full, finished or unclear.
2. **Renames sessions** by project and task: `Shop: checkout page redesign`.
3. **Writes a handoff file** for unfinished work, one page, checked against the actual code. A new chat reads it and carries on.
4. **Archives** the chats you approve. Nothing is deleted.

It also points out work that exists only on your computer: changes never committed, commits never pushed, a damaged git folder.

You can ask for one step only:

- "Rename my chats, don't archive anything"
- "This project's chat has a full context, write a handoff file"
- "Which chats have work I never pushed?"

## Where it works

| | Desktop app | Terminal |
|---|---|---|
| Find full and unclear chats | Yes | Yes |
| Write handoff files | Yes | Yes |
| Rename and archive | Claude does it | You get a list and do it yourself |

## Privacy

- The script only reads the transcripts in `~/.claude/projects`. It writes nothing and does not use the network.
- What it prints goes into your chat with Claude, like any file Claude reads. That includes short excerpts from your other chats.
- Common kinds of keys, tokens and passwords are hidden in that output. The filter can miss some, so do not rely on it alone.

## Limits

- A transcript does not record its context window, so "full" is an estimate.
- The transcript format is internal to Claude Code and may change.
- Version 0.1. It has been tried on one Windows computer so far: finding and matching chats on 84 real ones. The archive step has not been run from start to finish through the plugin yet.

## Use the script on its own

```bash
node plugins/tidy-chats/scripts/chats.mjs scan --days 30
node plugins/tidy-chats/scripts/chats.mjs show <id>
```

## Help out

Trying it on your own chats and [telling what went wrong](https://github.com/behruzbuilds/tidy-chats/issues) helps the most. For code, see [CONTRIBUTING.md](CONTRIBUTING.md).

MIT license.
