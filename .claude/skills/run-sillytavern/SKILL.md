---
name: run-sillytavern
description: Run, start, drive, test, and screenshot this SillyTavern fork, including the world-forge (Scene Tracker, Dice Oracle, body cycles, Key Moments) and npc-memory extensions. Use when asked to launch the app, confirm a change works in the real UI, inspect the prompt sent to the LLM, or run the unit, lint, or e2e tests.
---

SillyTavern is a Node server plus a browser UI. Drive it with
`.claude/skills/run-sillytavern/driver.mjs`: it boots a throwaway server, a mock
LLM and a headless browser, runs commands from stdin, then shuts everything
down. No API key needed. All state goes to a temp directory, never to `./data` or
`./config.yaml`.

Paths are relative to the repo root. Commands use Bash syntax (Git Bash on
Windows, where this was verified with Node 21 and Edge).

## Setup

```bash
npm ci --no-audit --no-fund
(cd tests && npm ci --no-audit --no-fund)
```

The second install supplies Playwright. The driver uses Playwright's Chromium if
present, else installed Chrome or Edge, so no browser download is needed when one
of those exists. On Ubuntu 26.04, Playwright 1.56 has no matching build: set
`PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64` when installing its Chromium.

If this checkout has no `node_modules` and sits in a synced folder (OneDrive),
install and run in a `git clone` elsewhere, and copy uncommitted changes over.

## Run (agent path)

```bash
node .claude/skills/run-sillytavern/driver.mjs <<'EOF'
setup
reply Anna Larsson steps in from the greenhouse.
send Hello there
slash /scene
wait-for #wf_scene_window
fill #wf_scene_day => 3
click .wf_scene_tab[data-tab="present"]
fill #wf_scene_present_name => Anna
click #wf_scene_present_add
ss present
click .wf_scene_tab[data-tab="dice"]
click #wf_dice_roll
send What happens now?
prompt scene_state|dice_oracle|NPC Memory
side-reply {"location":"the greenhouse","time":"evening","month":"","dayAdvance":1,"present":[{"name":"Mr. Black","role":"npc","mood":"calm"}],"left":[]}
click #wf_scene_refresh
wait-for #wf_scene_refresh:not(.wf_scene_busy)
text #wf_scene_status
console
EOF
```

This takes about 20 seconds. It exits 1 at the first failing command and saves
`failure.png`. **Open the screenshots**; a zero exit only means nothing timed out.

`setup` = `mock` + `world` + `char Seraphina`. The sample world carries
`[[NPC_MANIFEST]]` (Anna Larsson, Mr. Black), `[[BODY_CYCLES]]` and
`[[DICE_TABLES]]`, the last two read from `world-forge/samples/`.

| command | what it does |
|---|---|
| `setup [character]` | mock LLM + sample world + fresh chat |
| `mock` / `world [entries.json]` / `char <name>` | the same steps one at a time; `entries.json` is an array of lorebook entry fields (`comment`, `content`, `key`, `disable`, ...) |
| `reply <text>` / `side-reply <json>` | queue the next chat reply / side-LLM reply |
| `send <text>` | send a message and wait for the reply |
| `prompt [regex]` / `side-prompt [regex]` | messages in the last chat / side-LLM request |
| `slash </cmd>` | run a slash command |
| `click`, `fill <sel> => <text>`, `select <sel> => <value>`, `press`, `wait-for`, `text` | Playwright actions |
| `eval <js>` | evaluate in the page; `await` and `import('./scripts/x.js')` work |
| `ss [name] [selector]` | screenshot |
| `console [regex]` | browser errors, or all lines matching |
| `reload` | reload the page after editing `public/` |
| `e2e [filter] [flags]` | the repo's Playwright suite |

Flags: `--fresh` (wipe state), `--port N` (default 8123; N+1 is the mock),
`--dir PATH`, `--headed`, `--startup-timeout SEC` (default 180; the first boot builds
webpack) and `--ready-timeout SEC` (default 120; page load to `APP_READY`). Raise the last
two on a slow or 1-vCPU host. State, `server.log` and `shots/` are in `--dir`, by default
`<os tmpdir>/st-driver`. For parallel runs give each its own `--port` and `--dir`.

## Direct invocation

DOM-free frontend modules import straight into Node:

```bash
node -e "import('./public/scripts/llm-json.js').then(m => console.log(m.parseLlmJson('{\"a\": [1, 2,], \"b\": \"x', 'object')))"
```

Anything importing `script.js` (both extensions' `index.js`) needs the browser: use `eval`.

## Test

```bash
npm run lint
npm run lint --prefix tests
npm run test:unit --prefix tests
```

Expect all unit tests to pass (828 at 1.20.1) and lint to report 0 errors.

The e2e suite needs a running server, which the driver supplies:

```bash
echo "e2e ReasoningHiddenBlocks --workers=1" | node .claude/skills/run-sillytavern/driver.mjs
```

Filter to the file you need. The full suite is 555+ tests and each loads the whole
app (several seconds), so it takes 15+ minutes. To split it, run
`e2e --shard=1/3 --workers=3` and so on, each with its own `--port` and `--dir`; nine
workers at once saturated a 16-thread machine.

## Run (human path)

`npm start`, then open http://127.0.0.1:8000. It uses the real `./data` and
`./config.yaml`.

## Gotchas

- **"Preloader gone" is not "ready".** On a fresh data root the persona popup opens
  after the preloader disappears and blocks the rest of init: extensions are not
  hooked up and `/go` does nothing. The driver clicks it and waits for `APP_READY`.
- **Side-LLM features need a Connection Profile**, not just a connected API. Scene
  scan and Key Moments use the one under World Info -> LLM Filter; without it they
  only show a status line. That dropdown does not list newly created profiles
  until rebuilt, and setting it to a missing option silently selects nothing.
  `mock` handles both.
- **The Scene Tracker covers the Send button** at 1400x900. `send` presses Enter.
- **The Scene Tracker auto-scans every 3 AI messages** by default, so side requests
  can appear unprompted. The mock keeps separate queues so a scan cannot eat a
  queued chat `reply`; an unqueued side request gets `{}`.
- **npc-memory summarises every 4 messages**, several requests per NPC. They are side
  requests too, so `side-reply` answers them; `{}` stores nothing.
- **Cycles and calendar are seeded once per chat.** After changing a world, open a
  new chat (`char <name>`) or the old seed stays.
- **No cycle phase without a Day.** Set `#wf_scene_day` first.
- **`scripts/sync-contracts.sh --check` reports false drift on Windows** when git
  checked `contracts/` out with CRLF (`core.autocrlf=true`): it compares bytes.
  Confirm with `diff --strip-trailing-cr` before believing it.
- **`console` shows `Preset undefined not found`** after `setup` on 1.20.1. It appears
  without any change of yours and did not affect the flow above.
