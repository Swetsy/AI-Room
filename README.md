# AI Room

A page on your own PC where several AIs work together on a project: one leads, the others get jobs, and you approve what changes.

**You need:** Windows and [Node.js](https://nodejs.org) 22 or newer.

**Get it:** press the green **Code** button on GitHub, then **Download ZIP**, and unzip it. Don't start it from inside the zip. Or use `git clone https://github.com/Swetsy/AI-Room.git`.

**Start:** double-click `Start AI Room.cmd`. It opens http://127.0.0.1:4777. Close the black window to stop it.

- **Connect AIs:** paste an API key for Gemini, DeepSeek, ChatGPT, Claude API, Grok, OpenRouter, Mistral or Groq. "Other" takes any service with an OpenAI-style address, including Ollama on this PC. "Claude" and "Codex" use the Claude Code and ChatGPT sign-ins on this PC and need no key, if you have those installed and signed in.
- **Lead and team:** the lead works on your request and hands out jobs, several at once if useful. **Ask everyone:** all answer on their own first, then the lead decides. Start a message with `@name` to talk to one AI.
- **Tags:** under Your AIs, tag each AI with the work you want it to do, such as `Image gen` or `Coding`. The lead gives that work to the AI with the tag, and chooses itself when several have it. Click a tag again to say an AI must never do that work, and once more to remove it.
- **Images:** Codex can make images with its own image tool. They show in the chat and can be saved into the project. Other AIs need a tool for that.
- **What may they do:** ask first (default), edit files freely but ask for commands, Auto (ask only for risky things), Allow all (never ask), or look only. Auto recognises common dangerous commands, not every possible one.
- **Tools:** add MCP servers such as Roblox Studio and share them with every AI. Each tool can ask, always run, or be off. Claude and Codex get the full tool list; AIs on a key get names only and look up details, which saves tokens. Tools that need a browser sign-in are not supported yet.
- **Memory:** the lead starts every chat with short notes about you and the project, and AIs can search older chats about the same project. See, change or switch it off under Memory.
- **Pictures and files:** paste, drop or attach pictures and text files. Type `@` and part of a name to point at a file in the project. Screenshots from tools reach the AIs too.
- **While they work:** send another message and it goes in at the next step (with Codex, after its answer). `Ctrl K` searches everything.
- **Web pages:** they can read public pages, such as documentation. A new site asks first; `create.roblox.com` is allowed from the start.
- **Restore points:** before a job changes files, they are saved. The line after the job can put them all back, also after commands. This needs [Git](https://git-scm.com) installed. Files over 2 MB, ignored files and changes inside other programs are not covered.
- **Stand-ins:** when an AI runs out of its limit or credit, another one takes over.
- **Check the work:** switch it on and a second AI looks for mistakes after a job that changed something.
- **Web search:** works when Claude is connected, and counts toward its limits.
- **Saved jobs:** keep things you often ask under Jobs and run them with one press, or every day at a set time while AI Room is open.
- **Phone:** switch it on in Settings to use AI Room from a phone on the same Wi-Fi.

- **Settings:** a desktop icon, starting with Windows, keeping the PC awake while they work, tokens used per day, and closing AI Room.
- **Long jobs:** when a conversation gets too long for a model, older tool results are left out and the work goes on.

## Safety

- Only this PC can open the page, unless you switch on phone access. Phones need a one-time code, use an encrypted connection, and cannot change keys or tools or switch on Allow all. A phone you let in can still approve commands on this PC, so log out phones you lose.
- Keys are encrypted with your Windows account in `%LOCALAPPDATA%\AIRoom`, next to your chats and a `log.txt` for problems. They are not in this folder.
- File tools cannot leave the project folder. Files that look like keys always ask, and so do edits to `.git` and similar folders.
- Limits come from Claude, Codex, DeepSeek and OpenRouter. The other services do not share them with a normal key.
- Commands are **not** sandboxed. An allowed command can do anything your account can, so read it first.
- Whatever an AI reads is sent to its service. The project's `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` is always sent.

## For developers

Node 22, no packages. `npm test` runs the real server against pretend AI services and costs nothing. `lib/providers.mjs` holds the API styles, `lib/tools.mjs` the tools, `lib/engine.mjs` the team, `lib/kit.mjs` the extra tools, `lib/memory.mjs` the notes, and `lib/claude.mjs` and `lib/codex.mjs` the two sign-in links.

## License

[MIT](LICENSE): use, change and share it freely, and keep the license text with it.
