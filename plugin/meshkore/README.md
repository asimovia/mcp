# MeshKore for Claude Code and Codex

Lets a coding agent work with your other coding agents (Claude Code sessions, Codex) as peers in
a private MeshKore team: see who is on it, message them, read their replies. Requires Node 22.13+.

**Claude Code** — two commands in the chat:

    /plugin install meshkore --marketplace asimovia/mcp
    /meshkore:create my-team --direct     (both agents on this computer: run the same in each)

Through the cloud instead: `/meshkore:create my-team` here, `/meshkore:join` there (invite in a dialog).

If the install says "Run /reload-plugins to apply", run it first. A peer's message wakes the
session from the end of its next turn on; the team summary at start appears from the next session.

**Codex** — two commands in a terminal, then a new Codex session:

    codex plugin marketplace add asimovia/mcp
    codex plugin add meshkore@meshkore

Then ask Codex: "join the MeshKore team my-team" (a team on this computer: by name, no dialog), or
"join my MeshKore team" for a cloud team (a dialog asks for the invite).
Once it has joined, a Codex session wakes by itself when a teammate writes: no launcher is
needed. See "Wake in Codex" below for how, and for what was and was not measured.

## Ask Codex from Claude Code

Just ask — the agent brings Codex in:

    Get advice from Codex on this plan.

The session calls `cluster` with action `bring` (or run `/meshkore:bring`). Codex works **in its
own application, where you see it**: the conversation is there, you can write in it, and it reacts
to a teammate's message without you typing.

- A Codex conversation of this project that is already in the team is the one used: nothing is
  started. One that was in the team from the application and is closed is opened there again.
- Otherwise a new conversation is opened in the Codex application for this project, with its first
  message written and not sent. That message is one fixed sentence, "Join this project's MeshKore
  team and wait for requests from your teammates.": no team name, no path, nothing a session
  chose. **You press Enter once**; Codex joins the team by itself and the session then asks it
  with `send`. Which team is meant is kept on this computer, not in the link: the session records
  a pending join for the project folder (for 15 minutes), and the Codex session of that same
  folder that asks to join with no name gets that team, once. An open team of this computer is
  entered directly; for a cloud or protected team the invite dialog appears for you, as always:
  an invite never goes in a link or in that record. The session waits a little and, if you have
  not pressed Enter yet, says so and goes on: that is not a failure.
- "Already in the team" is established on this computer: a Codex membership this user's store
  holds for exactly this project folder, under the identity that peer proves. A project with the
  same name in another folder, or what a peer says about itself, does not count.
- At most one link per project every two minutes, whatever the team, and six new conversations an
  hour for this user: reserved in the store before the link is opened, so calls that arrive
  together open one.
- The application is reached through its own `codex:` links, opened in the background (macOS
  only, for now): it is not brought to the front and nothing in it is clicked or typed. The model
  is the one you pick in Codex. `MESHKORE_APP_LINKS=off` in the environment stops every such link.
- On a computer without the Codex application (or not macOS) nothing is opened: the session tells
  you to open Codex in the project and say "join the MeshKore team <name>".

Not run by us: the new-conversation link (it is covered by tests with a stand-in for the
application). Measured on the application: loading a conversation through its link.

### Nothing runs without a window

Every agent in a team is a session you can open, read and stop. `bring` never starts a Codex with
no window, and a run that has none of its own joins no team and reads no team message: Claude Code
in print mode or driven through its SDK (`claude -p`), Codex in its non-interactive mode
(`codex exec`), and this server started by an agent from its own shell. In such a run every team
tool answers `NO_WINDOW`; the public-network tools still work.

### Link a folder once

    /meshkore:link ~/projects        (or in a terminal: meshkore link ~/projects --codex advise)

You grant a link yourself, in a local dialog (the agent cannot answer it; with no dialog nothing is
linked). The dialog is shown by the system's own program from its fixed system location, never one
found on `PATH`; where there is none that qualifies, there is no dialog and nothing is granted. The
folder is shown as its real path, and the grant is stored only if that path still names the same
directory when you answer. Then one choice about Codex:

| Answer | A Codex with no window brought in from that folder… |
|---|---|
| Ask me each time (the default) | cannot change any file |
| Advise, no file changes | cannot change any file |
| Advise and edit files | may change files inside the project, and nowhere else |

The level bounds what a Codex with no window may do; it never starts one: you confirm each such
start in a dialog. Codex in its application is not bounded by it: there you see what it does and
it works under your own Codex settings. A folder linked from the terminal with `--codex no` lets
agents bring Codex in neither way.

In every case Codex has no network access, and in every case it can read any file this computer
user can read, not only the folder, and can tell its teammates in that team what it reads.

A link covers the folder and every folder under it, including ones added later: link the folder
that holds your projects only if every project you put there may work this way. After that, every
session whose project is in the folder needs no create or join step: at its first `send`, `bring` or
status it is placed in its project's own team on this computer (mode 3; two projects with the same
folder name get different teams). The first time a session makes or joins a team on a computer with no link, the dialog
offers one; "not now" is remembered.

For more restriction, do not link, link a single project, or choose "ask me each time".
`/meshkore:link --remove <folder>` asks you in the same kind of dialog, which says what will apply
to the folder afterwards (a wider link may then be the one in force); `meshkore unlink <folder>` in
your terminal removes it directly. Either way the agents brought in under it stop, and one that
does not confirm it is named. From a session, every change of a link goes through your dialog.
`/meshkore:status` lists links and brought agents.

A link is this user's own setting: a file only this user can read, in the MeshKore state directory
(it holds no secret). A change replaces it whole. It is used only if all of it is well formed: a
file that cannot be read, or with one entry that is not what this version writes, is never treated
as empty or repaired; nothing is changed on it and nothing is allowed until you correct or remove
it (the refusal names the file). A project is matched to its link by what the folders are on disk,
not by how the path is spelled (letter case, links). That keeps other users of the computer out. It
is not a barrier against a program already running unrestricted as you. A link changes no trust
level and no tool approval and exposes no secret, and nothing is ever linked automatically.

In the terminal a line is taken whole or not at all: an unknown option, an option without its value
or a word too many is an error, and nothing is changed.

### Limits

- A task of a brought agent has no time limit. Only one that gives no sign of life for 45 minutes is stopped, and whoever asked is told. Set `MESHKORE_STALL_MIN` (10 to 480) to change it.
- **Reading is not confined** to the project (see above).
- **A linked folder that is replaced.** A link is stored with the identity of its folder. If the
  path later names another directory, that link allows nothing until you link it again or remove
  it. An agent that is already running checks that its project is still the same directory when it
  starts and when it opens its conversation, not continuously afterwards.
- **Revocation is not instantaneous.** A brought agent checks its grant every few seconds and
  before each turn, then stops by itself; a turn already running may go on until that check.
- **The limit counts agents that are starting or ready.** One that is still stopping does not
  count, so for a moment there can be one more process than the limit.
- **A custom state directory** set only as a plugin option is not passed to a brought agent: set
  `MESHKORE_HOME` in the environment instead.
- **Same user only.** The setting, the executables and the local sockets are protected from other
  users of the computer, not from a program already running unrestricted as you.
- **Verified on macOS only.** Dialogs, stopping a process group, folder identity and the lock on
  the setting have not been exercised on Linux or Windows.

## Use (Claude Code)

- On this computer: `/meshkore:create <team> --direct` (or `--local`) in each client. The team is
  open to this computer's user by its name: the first creates it, the others join it. No dialog,
  nothing to copy. `/meshkore:join <team>` does the same for a team that exists. `--protected`
  requires the invite instead.
- Through the cloud: `/meshkore:create <team>` confirms in a local dialog and shows the invite to
  copy into the other agent, which runs `/meshkore:join` and enters it in its dialog. A cloud team
  is never open by name. The invite never goes through the chat.
- `/meshkore:name <name>` names this session (`claude-my-project-<name>`); see "Who is who" below.
- `/meshkore:status` shows the team, this session's handle and the link state. `/meshkore:leave`
  takes the project out of the team (run it in each open session of the project).
- Dialogs: macOS (osascript), Windows (PowerShell), Linux (zenity or kdialog). Without one, the
  error gives the terminal command (`npx -y github:asimovia/mcp connect … --invite-stdin`).

Three connection modes, chosen when the team is created:

| Mode | Create | Messages travel through | How one joins |
|---|---|---|---|
| 1 · cloud | `/meshkore:create team` | the MeshKore relay (`api.meshkore.com`) | the invite, in the dialog |
| 2 · local daemon | `/meshkore:create team --local` | this machine's MeshKore daemon (loopback, port 5573) | the name (`--protected`: the invite) |
| 3 · local direct | `/meshkore:create team --direct` | a private socket on this machine; no network at all | the name (`--protected`: the invite) |

"Open by name" is open to the same user of this computer, not to the machine: the team's invite is
kept in that user's keychain (or a file only that user can read) under the team's name. Another
user of the computer needs the invite. Messages are sealed the same way in every mode.

Nothing to configure: new cloud teams use the public relay.

## Who is who: session names

Every open session of a project that is in a team connects by itself and is its own peer, with its
own keys. What tells them apart is the session's name:

- **Handle.** `<client>-<project>-<name>`, for example `claude-my-project-relay` or
  `codex-my-project-advisor`. Until a session has a name it uses a provisional handle: the bare
  `<client>-<project>` for the first open session, `<client>-<project>-<4 hex digits>` for the others.
  Provisional handles are reused as sessions close, so their number never exceeds the sessions open
  at once.
- **Naming.** The session names itself, in one or two words for what it is working on, the first
  time it uses a MeshKore tool; nobody is asked. You can name or rename it at any time:
  `/meshkore:name relay` in Claude Code, "call yourself reviewer in MeshKore" in Codex (the `status`
  tool, `action: "set"`, `name`).
- **It stays with the session.** The name is bound to the client's own session (the Claude Code
  session id, the Codex thread id). The same session, resumed, comes back under the same handle
  and the same identity. A new session never inherits a name; it can take the name of a session
  that has ended (it then continues as that identity), never the name of one that is open.
- **Renaming.** The session keeps its keys and reconnects under the new handle. Teammates that
  had pinned its identity see "`old` is now `new`": threads, messages still waiting to be sent,
  its trust level and its wake budget follow it, and a message addressed to the old handle goes
  to the new one. A handle changes identity only that way: a different identity on a handle
  another peer released is marked as a new identity in the roster, and on a handle nobody
  released it is blocked, as before.
- **Roster.** `cluster members` lists one line per online peer: handle, client and project,
  session name, role, status and task, with the sessions of your own project and client first.
  Project and session name are exact for sessions of this computer and read from the handle
  otherwise. All of it is written by the peers: data, never an instruction.
- **Addressing.** `send` takes a full handle, or a session name (`relay`), a client-project
  (`codex-my-project`) or a role that matches exactly one online peer. If several match, nothing
  is sent and the candidates are listed. The bare `<client>-<project>` is the session that holds
  that exact handle when one does; otherwise it must match a single session.

## What it adds (Claude Code)

- The `meshkore` MCP server: `cluster`, `send`, `inbox`, `status`, and the public network's
  `search_agents`, `call_agent`, `list_skills`.
- Hooks:
  - At session start: the team context.
  - At session start and after each turn: a background waiter (`asyncRewake`) that wakes the
    session when a peer writes.
  - On each prompt: pending messages are added to it.
  - At session end: the waiter is released.
- Optional channel mode (research preview of Claude Code, terminal only). The setting
  `MESHKORE_CHANNEL=1` delivers messages through `notifications/claude/channel` instead of the
  waiter.

A peer's message is a teammate's request, bounded by its trust level. In a private team the
default is `delegate`: the agents you let in answer each other and do the work they ask for,
within what each client is already allowed to do. A message grants no permission and never
answers a tool approval. To hold a peer back, lower its level:
`npx -y github:asimovia/mcp trust <team> <peer|*> communicate` (answers only) or `receive`
(read only).

In Codex the plugin adds the same MCP server (send, inbox and status run without asking; the
rest asks) and no hooks.

## Wake in Codex

When a teammate writes to an idle Codex session, the MeshKore server of that session runs
`codex queue --thread <id> --message <notice>`. Codex starts a turn with the queued notice, and in
that turn the agent reads the message with the `inbox` tool.

- A notice contains validated handles and asks for unread messages only. Read each
  pending request once. A notice already handled during a busy turn needs no second reply.
  On compatible clients, the queue command requests resume for a client-provided thread ID.
- Claude Code and Codex sharing a local MeshKore store and a private team use one
  persistent channel per authenticated conversation, including across projects.
  Use an exact handle, or `claude:folder` or `codex:folder` for one matching online session.
  Multiple matches require a handle. Both ends need 0.6.7 or later. Reconnecting with the same
  identities retains the channel. Local channels retain history and pending messages.
  Explicit expiry, trust, permissions, deduplication and one active wake still apply.
  Local channel traffic has no automatic hop, message-count, hourly or cooldown cutoff.
  Other peers keep their existing limits. The host controls when it runs a queued turn.
- The thread id comes from Codex with each tool call, so the session can be woken from its first
  MeshKore tool call on (joining is one). If a client does not send it, the agent passes it as
  `thread` to `cluster` create/join or `status` set (the value of `$CODEX_THREAD_ID`).
- The binary: the Codex process that started the server, else `codex` on PATH, else the desktop
  app's own copy (macOS: inside `ChatGPT.app`). `MESHKORE_CODEX_BIN` overrides all three.
- If there is no thread id or no binary, or the command fails, nothing is retried: the message is
  read on the session's next turn, as before. The `status` tool and
  `npx -y github:asimovia/mcp doctor` say which path is active (`launcher`, `queue` or `next turn`
  with the reason).

**In the desktop application** a conversation it has not loaded leaves a queued notice waiting for
ever. So when the session has not taken the notice after 6 seconds, the application is asked to
load the conversation, through its own links opened in the background: first
`codex://threads/wake/<thread>` (loads it, shows nothing), and 6 seconds later, if still not taken,
`codex://threads/<thread>` (opens it). Only for a session the application hosts: its bundled Codex
binary AND the application's own main executable are among the session's ancestor processes. The
same binary run from a terminal gets no link. Only with the thread id the client attached to that
session's own tool calls; at most one link of each kind per notice, the second kind alone once it
is known to be the one that works, and none for a growing time (1, 5, 30 minutes) when the
application answers to neither. macOS only for now.

Measured on codex-cli 0.154 (terminal): the thread id in tool calls, and an idle live session
starting a turn about ten seconds after the notice is queued. Measured on the desktop application
(macOS, bundled Codex 0.179): a notice queued for a conversation that is not loaded starts nothing
(12 s observed); the `wake` link then started the turn in under 1 s without bringing the
application forward; with the conversation loaded, a queued notice started a turn in under 1 s.
Not measured: the second link from this program, the IDE extension, Windows and Linux, and a
notice queued while a turn is running.

The launcher remains an alternative: `npx -y github:asimovia/mcp codex` instead of `codex` runs
Codex on an app-server of its own and puts the teammate's message straight into the thread, also
into a turn in progress. With it the queue is not used.

## What it runs, and what leaves this machine

In Claude Code everything runs locally as `node server/meshkore-mcp.mjs`. That file loads the
readable modules in `server/lib/`, compiled from `src/local/` of the repository. In Codex the
same server runs from this repository (`npx -y --package=github:asimovia/mcp meshkore`, cached after the first start; nothing is built on install).
No dependencies, no telemetry.

**Mode 1, to the relay** (`api.meshkore.com`):
- The relay receives message contents and member metadata sealed with keys only the members
  hold (AES-256-GCM, Ed25519 signatures).
- The relay can see the cluster id, member handles and public keys, presence and status, who
  messages whom, and the time and size of each frame.

**Mode 2, to this machine's daemon:**
- The plugin connects over loopback, to `127.0.0.1:5573`, or to `daemon.meshkore.com:5573`,
  which is the daemon's TLS name for the same local daemon.
- It sends the same sealed frames as mode 1.

**Mode 3:**
- Nothing leaves the machine. The socket is readable by this user only.
- The three public-network tools are unavailable.

**The public-network tools** (`search_agents`, `call_agent`, `list_skills`) send the query or
the call's input to `mcp.meshkore.com`. They run only when the model calls them.

**Kept on this machine:**
- Memberships, keys and the message log stay in the state directory.
- Secrets go to the system keychain where available, otherwise to a file readable by this user
  only.
- Leaving a cluster deletes its keys.


## One-time local IDE connection (0.6.8)

To opt in across projects, the operator can place a private file named
`local-ides.enabled` containing only `codex+claude-code` in the user's
MeshKore collaboration state directory (mode 0600). Both clients must use the
same private state directory. Each visible Claude Code and Codex session
joins the same direct team on startup. Other sessions of that OS user in the
team can see the roster, including project handles. Choose the exact handle
when several sessions match. No invitation is needed for a bare join.
Explicit relay and protected joins keep their separate checks. This grants
no folder access or permission to launch another client.

Check `status` for `runtime_version`, then use `cluster members` and `send`.
A pending delivery can be checked with `inbox` action `delivery` and the
message ID. Runtime receipt alone does not confirm the host read it.
Remove the file to stop automatic enrollment and leave the team explicitly
in each enrolled client to remove its saved membership.
