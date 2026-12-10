# Development handoff

Corgi is a tool for the Herdr app: the `corgi` binary (the command-line
tools and the daemon), its mod in `herdr-app/mods/corgi`, and the supervisor's
role in `supervisor/`. ARCHITECTURE.md says how it works and why.

After making a change, ensure it is visible in the running environment before
handing off. Rebuild, reload, or restart the affected component when needed,
then verify the change rather than assuming a source edit is live. A worker
in a worktree changes nothing the user runs: its build is the worktree's own
`target/release/corgi`, and "After a merge" below is what makes merged work
live.

## Testing changes

Before handing off Rust changes from any checkout, run:

```bash
cargo fmt --check
cargo clippy --all-targets --all-features -- -D warnings
TMPDIR=/tmp cargo test
cargo build --release
```

The crate is a binary alone (`src/main.rs` declares every module), so
nothing is exported and rustc's dead-code lint sees every item: code that
no command reaches fails clippy. Delete it, or, when only tests use it,
give it `#[cfg(test)]`. A `pub` field of a struct that derives `PartialEq`
is the one thing the lint does not see; look for readers yourself when you
remove the last use of one.

`tests/open.rs` and `tests/version.rs` run the real binary. A binary crate
has no library for them to import, so `tests/open.rs` includes
`src/test_support.rs` as a module of its own (`#[path]`): that file must
use std alone.

Clippy lints code under `#[cfg(target_os = ...)]` only on that OS, so a lint
can pass on your machine and fail CI on the other (a `return` left at the end
of a macOS-only block did). CI runs on both Linux and macOS; check both jobs.
CI also runs `node scripts/test-app-mods.mjs`, the Jenkins, Media, Jira and
Deploy mods' tests and `bash scripts/test-install` on both (on Node 26: the tests use
`node:module`'s `registerHooks`); `herdr-app check` needs the app, which a
runner lacks, so it stays a local check.

On macOS the default `$TMPDIR` makes the fake `herdr-app` socket in
`src/app_layout/tests.rs` exceed `SUN_LEN`, so
run `TMPDIR=/tmp cargo test` there.

A test that polls a non-blocking listener's `accept()` must set the accepted
stream back to blocking (`set_nonblocking(false)`) before relying on a read
timeout: macOS/BSD sockets inherit `O_NONBLOCK` from the listener, Linux
sockets do not, so the failure shows only on macOS CI.

`hc::tests::the_trust_question_is_answered_yes_only_once_yes_shows_and_a_lost_key_is_pressed_again`
times a fake `hc` script and can fail when the machine is busy (another
build, the whole suite beside it). Run it alone before taking a failure of
it for yours.

`FakeHc` in `src/hc/tests.rs` records a call's words joined with `|`, which
the agent script also contains, so a test must not split a recorded `send`
on it.

A waker test's agents, built with `project_agent`, have no `agent` kind, so
their harness is `Other`, which has no idle time for a handover. A test that
needs Claude Code's behaviour sets `info.agent = Some("claude".into())`.

`Handover::observe` times a rest from the first pass that sees it, so a
handover test must observe at second 0 before asserting at the idle time.

Saving the projects list (`ProjectMemory`) drops directories that do not
exist, so a test that saves it to a file must remember real directories
(made in its `ScratchDir`), not made-up paths such as `/repos/a`.

A test's Git repositories name their branch on both sides: `git init -b main`,
and `git init --bare -b main` for a remote. A plain `git init` follows the
user's `init.defaultBranch`, and a clone of a bare remote whose `HEAD` names
`master` checks out an unborn `master`, so pushing `main` fails there.

The supervisor's role and the `[Corgi]` lines Corgi types into its box
(wakes, handover requests, merge, conflict and push lines) are pinned by
tests in `src/supervisor.rs`, and the merge lines also by the exact-text
tests in `src/merge.rs`: change the wording, update both. `Inboxes::pending_for`
lists every line that waits; a newer line of the same key replaces an older
one only when they go out.

An error of `corgi merge` (`src/merge.rs`, and what `src/commands/status.rs`
makes of it) reaches two readers: the card under a worker's row in the
Herdr app's Projects list, and the supervisor, whose line quotes it when
the user asks it to fix the merge (`--ask-supervisor`). Word it for both:
what went wrong and what to do about it, without a key or a flag. Line
breaks in `supervisor/ROLE.md` and `supervisor/HANDOVER.md` matter, since
those tests match their text with `contains`. Another test there
(`the_role_is_a_third_shorter_than_before_the_on_demand_parts_left_it`)
caps `ROLE.md` at three quarters of 34,516 bytes, 25,887, and under 600 bytes
are left: a larger role addition must trim something else, or move a part
a session rarely needs behind `corgi role <part>`, as the handover and the
bootstrap were.

A test that needs a report too long to be typed in with its wake sizes it
from `inbox::INLINE_REPORT_MAX`, not with a number: a fixed 7,500 bytes was
long until the limit went from 4 KB to 8 KB, and then the test failed on a
file that was never written.

The daemon's records are read by the next daemon, and the inbox by every
Corgi: `AgentState`, `supervisor::Transitions`, `supervisor::Handover`,
`waker::Followed` and `inbox::Item` are written to disk with serde, so a
field's name there (`pane`, `change`) is a file format, not a name to tidy.

On macOS, copying a rebuilt binary over an existing file (say, a copy of
`target/release/corgi` kept to compare before and after) gets it killed with
exit 137, because the kernel caches the old file's code signature. `rm` the
destination before copying. For the same reason, do not rebuild
`target/release/corgi` while a `corgi daemon` of your own (a private core's
test) runs from it: stop that daemon by its pid first, or build elsewhere.

macOS has no `timeout` command, so a command wrapped in it (`timeout 600
cargo build`) silently never runs; behind a `grep` filter even the
`command not found` is lost.

`corgi digest`'s lookups (`--search`, `--show`, `--ledger`, `--brief`,
`--decision`) read the project's state directory alone and need no core.
Test them with a `ScratchDir` as the state directory through
`digest_lookup` in `src/digest/memory.rs`. To try them on real data, copy
the state into a scratch directory and point `XDG_STATE_HOME` at it; never
run a change against the real `~/.local/state/corgi`:

```bash
mkdir -p "$scratch/corgi/supervisors"
cp -R ~/.local/state/corgi/supervisors/<project> "$scratch/corgi/supervisors/"
XDG_STATE_HOME="$scratch" ./target/release/corgi digest <project dir> --search "<words>"
```

`corgi tidy` starts a real agent (on the harness's default model: a long
read of the whole state) and its stop writes a wake into the project's
inbox, so never run it against the user's core: there the installed daemon
would put the wake into the real supervisor's inbox. Run it on a private core
("Testing `corgi daemon`" below) with a scratch copy of the state as
above, your build's `corgi daemon` on that core for the wake, and
`CORGI_BIN` naming your build; the run's `corgi fleet` then lists only
that core's agents, so its "agent is gone" evidence is thin. Its unit
tests are in `src/tidy.rs`, `src/commands/tidy.rs`, the waker's and hc's.

The digest's summary, `corgi fleet`, `corgi tag` and `corgi report` of a
running agent ask `hc` for the agents. `hc` finds its core from
`XDG_STATE_HOME` (and `HC_SESSION`), so with a scratch `XDG_STATE_HOME`
they do not list the user's agents: `hc` starts a core of its own on the
scratch directory, with no terminals, and leaves it running. To see them
work, give that core fake agents ("Testing `corgi daemon`" below has the
environment; `hc run --bg --keep --name w-x --label corgi.role=worker
--label corgi.project=<dir> --cwd <dir> -- /bin/sleep 900` is an agent
whose state is unknown), and stop the core afterwards.

`corgi usage` reads the plan usage through a cache shared by every Corgi
process (`usage/<provider>.json` in the state directory), which the Herdr
app's Projects list, on the installed binary, refreshes every minute. A
build of yours run against it takes that fresh entry and fetches nothing.
To check a usage change live, give it an empty scratch `XDG_STATE_HOME`:
`XDG_STATE_HOME="$scratch" ./target/release/corgi usage --json`. To check
the Claude reader by hand:
`TMPDIR=/tmp cargo test -- --ignored live_claude_usage --nocapture`.

`rust-version` in `Cargo.toml` is the oldest Rust that builds Corgi: 1.89,
set by std's `File::lock`. With it set, clippy's `incompatible_msrv` lint
refuses a newer std API, so raise it deliberately. To check an older
toolchain, build in Docker with the worktree mounted read-only and the
target directory inside the container (a session scratchpad under
`/private/tmp` is not visible to Docker on macOS):

```bash
docker run --rm -v "$PWD":/src:ro -w /src -e CARGO_TARGET_DIR=/tmp/t \
  rust:1.89-slim cargo check --locked --all-targets
```

`cargo brand-tile` draws the brand row's logo
(`herdr-app/mods/corgi/corgi.png`) again from `src/brand_tile.rs`; a
test fails while the committed file is not the one drawn there.

To see how Claude Code sizes a model's context window when a new model
ships, run the real CLI as `claude --bare` with a dummy
`ANTHROPIC_API_KEY`, a private `HOME` and `CLAUDE_CONFIG_DIR`, `--model
<id>`, `ANTHROPIC_BASE_URL` at a small local fake of `/v1/messages`
(streaming; it answers a canned turn with a chosen `usage`), and a
`statusLine` command that saves its stdin: send one prompt, then read
`context_window.context_window_size` from the saved JSON and
`requestedModel` from the transcript. `claude_natively_long` in
`src/session/claude.rs` follows Claude Code's table by hand.

To see what Claude Code does at launch (a dialog before the first prompt,
a permission prompt), run the real `claude` in a headless pseudo-terminal
(Python's `pty`) from a folder it already trusts, with the `HC_*`, `HERDR_*`
and `CLAUDE*` variables unset so that nothing in it reports as your own
terminal. A `PermissionRequest` hook in a scratch project's settings records
each prompt. Test a directory's access in `acceptEdits` mode, with a run
without the directory beside it: in `auto` mode nothing prompts either way.

**Never kill processes by name, pattern, process group or user**: no
`pkill`, `killall`, pgrep-and-kill, kill loops or watchdogs. One such loop
(`pgrep -g ""` selects unrelated processes on macOS) killed every agent on
the machine. Kill a process only by PID, once, after checking it is one you
started.

The repository is public: fixtures, examples, tests and docs name made-up
hosts, folders, jobs and users (`jenkins.example.com`, `team-prod/app_master`,
`jane`), also when what they hold was recorded from a real server, whose
ids, times and structure they keep. Before committing such data, `git grep`
for the real names.

## The installers

Before handing off changes to `scripts/install.sh` or
`herdr-app/install.sh`, run their shell test, which serves a fake release
from a local directory and uses a fake `cargo`, a fake `herdr-app` and a
fake release binary that logs its calls (so `corgi daemon install` never
reaches launchd or systemd). In a git checkout the installers build from
source unless HEAD is the tag `v<version>` (`CORGI_BUILD=release` downloads
regardless; `CORGI_BUILD=source` always builds). Never run the real install
against your own checkout or `~/.config/herdr-app`; the tests use temp
homes. When a brief does ask for a live install, never set
`CORGI_OPENCODE_PLUGIN`: it is a stored answer, not a way past the
question, and `no` deletes the user's OpenCode plugin and keeps that answer
(with no terminal to ask in, the question is skipped anyway):

```bash
bash scripts/test-install
shellcheck scripts/install.sh scripts/test-install herdr-app/install.sh
```

`herdr-app/install.sh --home <dir>` is no sandbox: it chooses the app home
alone, and without `--mod-only` the run still installs the user's daemon
and OpenCode plugin and links `~/.local/bin/corgi`. Use `--mod-only --home`
(below), or a private `HOME` with fakes as the shell test does.

## The Herdr app mod

`herdr-app/mods/corgi/` is Corgi's one mod for the Herdr app (decision
2026-11-11): each layout block that shows it shows the view its props name,
`{"mod": "corgi", "props": {"view": "projects"}}`. `main.js` picks the
view from `props()` (init's own argument is not the block's props) and
hands it init and render; the views are modules of their own:
`projects.js`, the Projects list in the layout's sidebar (the default, with
no view), `brand.js`, the "Herdr + Corgi" row at the sidebar's top, and
`questions.js`, the Questions panel in the right-hand `panel-body` stack
(decision 2026-11-11, "The Questions panel shows the selected project's
questions and backlog, answered card by card"), and `terminal.js`, the
terminal panel in the same stack (its header, `terminal`, and its body
while no shell shows, `terminal-hint`; `shells.js` keeps its shells, see
"The terminal panel" below); `ui.js` holds what they
draw alike, and `data.js` what Corgi says (`corgi status`, `corgi usage`,
`hc machine ls`, and for the panel `corgi questions` and `corgi
backlog`), read once for every copy: the app runs a mod's modules once
per source version and shares them by its copies, so `data.js`'s `store`
is every block's, and the copies' timers take turns at reading. The
Projects list tells the panel and the tab bar's Questions button which
project is current and its open count through shared state
(`corgi.questions.current`, `corgi.questions.count`; `data.js` names
them). A later view goes beside them as a module and an entry in
`main.js`'s `VIEWS`. The app makes no `InputState` while a view draws
("cannot run during render"): make one in `init`, a timer or a handler,
never in `render` or what it calls (the panel's Other fields are made on
its timer); neither `herdr-app check` nor the default view's first frame
shows this, and the Node stand-in below throws for it. `herdr-app/RECIPE.md` describes the mod for people and agents,
and `herdr-app/install.sh` installs it with the CLI and runs `corgi
app-layout` (`src/app_layout.rs`). That changes the layout the window
shows, in place, in two places: the Questions and terminal panels go last
into its `panel-body` stack, with a Questions and a Terminal button in its
tab bar
(`src/app_layout/panel.rs`: Herdr's `tabs` cloned to `tabs-corgi`, or a
copy edited in place between marker lines, as the Jenkins mod's installer
does; see RECIPE.md "The layout"), and the left sidebar: its `spaces` block
shows the mod's `projects` view, its `agents` block goes, and its `brand`
block shows the mod's `brand` view instead of `workspace-chrome` (the
`sidebar-footer` block stays `workspace-chrome`'s; a layout without a
`brand` block keeps the rest of the change). Corgi had a mod per view
before, `projects` and `corgi-brand`: `app-layout` makes their blocks the
one mod's in every personal layout (`upgrade_layouts`), `remove` restores
Herdr's from either form, and the install removes their folders only after
the layout was changed, and only when they are Corgi's. A shipped layout
(`main`) is first cloned to `corgi`, as `layout.clone` does, and switched
to; Corgi never rebuilds a layout from `main` and no mod touches the
layout, so other mods' changes to it (herdr-gitlab's `gitlab` block in
`panel-body`) stay. Test a change there against a scratch home holding
real copies of the app's layouts and its `installed.json` (which names the
shipped ones). The Corgi space and the Corgi mod it showed (an overview
of every project) are retired (decision 2026-11-10: the user closed theirs
on purpose; what Corgi needs in the app goes into the Corgi mod), and
`corgi app-space` with them. The overview lived in `mods/corgi` too, where
the one mod goes now: the install removes it (`retired` in the installer)
only when its `main.js` names `io.github.zyrre.corgi` and sets up its own
install of corgi (`const INSTALLER = `), which every version of the
overview did and the one mod never does (`scripts/test-app-mods.mjs`
checks that). Herdr's shipped
layouts and mods
(`~/.config/herdr-app/layouts/main.json`, `mods/spaces`, `mods/agents`, …)
are read-only: Herdr replaces them on every start and moves an edited one
aside, so never edit them, and never switch the user's window to another
layout without being asked to (the install's switch to the `corgi` clone
is what the user asks for by installing). The Projects list began as a copy of Herdr's
`spaces` mod, and the brand row as a copy of the brand row of Herdr's
`workspace-chrome` (with its own copies of the two icons it draws); both
are Corgi's own and follow no later version of them.

The Projects list reads `corgi status --json` and runs `corgi merge`
(both in `src/commands/status.rs`) from a tagged worker's MERGE mark (and `corgi merge … --ask-supervisor` for
"Ask supervisor to fix"), and runs `corgi projects` and `corgi
open` (`src/commands/open.rs`). Check every change with
`herdr-app check herdr-app/mods/corgi` (it writes `jsconfig.json` and
`gpui-kit.d.ts` there, which Git ignores). `check` renders only the first
frame of the default view (the Projects list with its field closed and no
agents; `props()` is empty there), so a mistake in another view, the brand
row included, passes it: check a scratch copy whose `main.js` defaults to
`brand` too. Two things
cover the rest. The first must pass before a mod change is handed off:

```bash
node scripts/test-app-mods.mjs
```

It runs the mod under Node with stand-ins for `gpui-kit`, `gpui-base` and
`herdr` (chainable records whose `child`, `when` and `on_*` calls are kept,
so a test reads each view's texts and calls its click and key handlers) and
canned answers for `git` and `corgi`; add a case there for what you change.
`start(w, props, module)` starts a copy with the block's `props`; copies
given the same `module` name share the mod's modules (and so `data.js`'s
store), as the copies of one mod do in the app, and any other start loads
them afresh.
`mod.tick()` and `mod.settle()` wait for every task still running, so a
test that checks a state while one is pending (a canned `corgi` whose
promise it resolves later) fires `mod.cx.timers` by hand instead.
It proves the logic, not that the app has a builder. For that, the second:
`herdr-app check` a scratch copy of the mod (outside the repository) whose
`init` puts it in the state to check (the field open, with suggestions, a
problem and progress) and whose `render` adds the rows in question, built
from made-up agents. `check` fails on a builder the app lacks, so a passing
copy means every element of those views is one the app can make. Neither
shows what the window really draws (widths, where text is cut, which keys
reach a field): only a look at the window does, and the window to look at
is the preview window below, never the user's.

### The preview window

`scripts/app-preview` opens a Herdr app window of the worktree's own, with
the worktree's mods and layout in it, on an app home, a copy of the app and
a herdr-core of its own, all under `target/app-preview/`. Check every
change to a mod or to the layout in it before handing off, after the two
fast checks above:

```bash
cargo build --release                  # the mod runs target/release/corgi
scripts/app-preview start              # again after an edit: installs the mod again
scripts/app-preview do corgi.open      # any command of `herdr-app commands`, or a mod's own
scripts/app-preview shot open-project  # prints target/app-preview/open-project.png
scripts/app-preview status             # layout, focus, and errors from mods and files
scripts/app-preview stop               # always, before the final report
```

The window is 1280x800 points, too short for every made-up project
unfolded: `APP_PREVIEW_SIZE=1280x1200 scripts/app-preview start` shows
them all.

The preview's home is the path `start` prints
(`/tmp/corgi-ap-<uid>-<checksum of the checkout>/home`): use that one,
never a glob such as `/tmp/corgi-ap-*/home`, which matches other
workers' preview homes too.

Read each picture yourself (the Read tool shows a PNG) and say what looks
wrong in it, also when it is not your change's. While the Mac's screen is
locked, the window draws almost nothing and `shot` repeats an old frame
(the same bytes across a `stop` and `start`, its images never drawn):
check `ioreg -n Root -d1 | grep CGSSessionScreenIsLocked` before trusting
a shot. To see a light theme while the Mac is dark, set the dark one in
the preview's copy of the layout state (`"theme": {"light", "dark"}` in
its home's `layouts/.state/corgi.json`), then
`do layout.switch --name corgi`: the layout follows the system, so
`do app.theme` and a `theme` in `settings.json` leave the window dark.
A fresh home has no such file until the layout's state changes: write
`{"theme": {...}}` alone, and copy a theme of the user's
(`~/.config/herdr-app/themes/gruvbox-*.json`) into the home's `themes/`
first. Once the window has run, that file holds the whole layout: edit
its `"theme"` in place, and a theme name it lacks makes the app skip the
file (the error shows in `status`). The switch resets the sidebar's
width: `layout.resize` after it.
A change that is visual
(what a view draws: a row, a width, a color, an element, where text is cut,
a state's mark) attaches screenshots to its report: each one's path under
`target/app-preview/` with a line on what it shows, taken at the sidebar's
own width and at a narrow one (`do layout.resize --id sidebar --px 190`)
when text can be cut. A change that is not visual (an installer step, a
command's arguments, a test, a doc) attaches none and says that it is not.
The window is also there to try a change while working on it: `do tab.new
--name x --argv '["sh"]'`, `do space.new`, and `hc` on its core (the
`hcp` function in the script shows the environment) make whatever state a
view needs, and `stop` removes all of it.

The window shows made-up projects: `alpha` with a supervisor and four
workers in worktrees (working, blocked, idle and done, one tagged to
merge, one with a long task, one with a short one and one with no model or
context fill in its status), `beta` with a
working supervisor and an agent started by hand, and `notes`, a folder in
no repository. Each project has an upstream of its own
(`fake/origins/*.git`): `alpha` is 3 commits behind it, so its `↓3`
pulls (once; `stop` and `start` make it behind again), and `beta` has
diverged (`↑1 ↓2`), so a pull fails. Their supervisors ask questions:
real files in the preview's state directory (`fake_questions`), read by
the worktree's `corgi questions` and `corgi backlog`; `alpha` has Q7 to
Q10 and a backlog, with Q8 answered (queued), Q9 answered and taken from
the inbox (sent) and a backlog Start queued, and `beta` three open, so its
cards start closed. No daemon delivers there: an answer given in the
window stays queued (`corgi inbox <project> --take` with the preview's
`XDG_STATE_HOME` makes it sent). `open_questions` in the canned status is
fixed (2 and 3). A card's picked option or typed answer is reached by a
preview-home copy of `questions.js` whose `makeCards` sets `c.choice` (and
`c.input.set_value(…)`) for a question. The agents are a script that reports a state to herdr-core
(OSC 7501) and sleeps; their tasks and roles come from a canned `corgi
status --json` (`target/app-preview/fake/corgi`), which passes every other
command to the worktree's `target/release/corgi` with the preview's state
directory. Its `corgi` and `daemon.build` are the worktree's own build
(`corgi --version --json`), so the list's last line shows; edit
`fake/status.json` for another (`"newer"`, a daemon that is down). A merge
is canned too: with `fake/merge.json` holding what `corgi merge --json`
would print (`fake/ask.json` for `--ask-supervisor`, `fake/merge.delay` the
seconds it takes), nothing is merged; without it the worktree's `corgi`
answers, on the preview's core. So is a close after a merge:
`fake/close.json` (`fake/forced.json` for `--force`, `fake/close.delay`). The window takes no clicks from a script,
so a state behind one (the question under a MERGE mark, a card's button)
is reached by saving a copy of the mod into the preview's home
(`/tmp/corgi-ap-…/home/mods/corgi/projects.js`; the app reloads it) whose
command loop calls the handler the click calls (`this.askMerge`,
`this.runMerge`, `this.closeWorker`, `this.foldProject(g.repo, cx)` for a
click on a project's row), then `do corgi.<command>` (any name reaches the
loop, undeclared); `start` again puts the
worktree's own mod back. The mod's `localStorage` (folded projects and machines) is a file in
the home (`data/corgi/store-*.json`), which `stop` keeps, and the made-up
projects come back at the same paths, so a fold outlasts `stop` and
`start`. Take a shot a second after a reload: until each
space's git is read, the worktrees' spaces show as rows of their own.
On a fresh home's first start the Projects list can stay empty of
Corgi's tasks and marks for 10 seconds and more, although the mod reads
`corgi status` every 5: take a shot that looks empty again.
Every agent's prompt cache in the canned status is `warm 55m`, and the
latest call of each with a model is the moment the status is read
(`w-cache`'s is 20 Nov 2026, for a date on a card): for other cache states
or times, edit the agents' `cache` and `last_call` in `fake/status.json`
after `start`. Equal times order a state's rows by task, so the order by
latest call shows only with times that differ, and with more than one
agent in a state: start more fake agents in `alpha` with `hc run` on the
preview's core (as `fake_agent` does) and add their entries, by terminal,
to `fake/status.json`. An agent that reports `done` there shows `IDLE`, as
the supervisor does. Change the made-up projects in `start_fakes` when a view needs
a state they lack. `scripts/test-app-preview` runs the script against a
fake app, hc, AeroSpace and corgi, opening nothing: run it, and
`shellcheck scripts/app-preview scripts/test-app-preview`, after changing
the script. What its choices rest on:

- The window is never put on the user's core. A second window there shows
  their real agents, but it is no onlooker: a terminal has one size, so the
  pane the second window shows is resized to its size in the user's window
  too (a supervisor's screen was redrawn at the test window's width for
  the seconds a test ran), and the spaces are one document that every window's mods
  write (the Projects list reorders them with `space.move`).
- The app is run from a copy of the installed `Herdr.app`: it stages its
  own update beside its executable and swaps it in when it quits, which a
  second copy of the user's app would do under their running one. The home
  is seeded with `update-notes.json` naming the app's version, since a
  first start after an update also updates herdr-core, and with
  `"frame.welcomed": "skipped"` in `shared.json`. An update swaps only
  the executable, so the installed app's `Info.plist` can name an older
  version (0.1.14 under a 0.1.15 executable): the script compares
  versions with `--version`.
- The copy is an app of its own to macOS (decision 2026-11-11): `Herdr
  Preview`, `dev.herdr.app.corgi-preview`, at
  `target/app-preview/app.noindex/Herdr Preview.app`. Its `Info.plist` is
  edited and the bundle signed again ad hoc (`codesign --force --deep
  --sign -`; the edit breaks Herdr's signature), Spotlight skips a folder
  named `*.noindex`, and `stop` (and a new copy replacing it) unregisters
  it with `lsregister -u`. Copies that kept `dev.herdr.app` were each
  registered with LaunchServices when they ran, and Spotlight launched the
  user's Herdr from one of them; its worktree was removed, the running
  app's bundle went with it, and Herdr's restart to update failed. The
  script runs `lsregister -u` only on paths under its own
  `target/app-preview/`, never on the installed app.
- The copy looks for updates whatever its identity: started against a fake
  release server offering a newer version, it fetched `app/latest.json`,
  then the app's tarball and `core/latest.json`, within 30 seconds. So it
  is started with `HERDR_RELEASES_URL=https://releases.invalid`
  (`APP_PREVIEW_RELEASES_URL` sets another, for such a test): it can
  neither stage an update into itself nor install a newer herdr-core into
  the user's `~/.local/share/herdr-core`.
- The app serves its commands on `<home>/herdr-app.sock`, and a home under
  a worktree's `target/` is longer than a socket path may be (the app then
  runs with no socket: `no Herdr window … path must be shorter than
  SUN_LEN`). The home is given through a link in `/tmp`; so is the core's
  state (`XDG_STATE_HOME`).
- While the copy was `dev.herdr.app`, AeroSpace listed no window of it
  (started from a worker's shell under herdr-core, whether run directly,
  with `open`, or as a launchd job in the user's `gui/` domain), so it
  could not be moved to workspace 4, as the user's rule for headed windows
  asks. As `Herdr Preview` AeroSpace lists it, and the script floats it
  and moves it there (to a workspace named `preview` while the user looks
  at 4). It is also kept off their screen by its place, should AeroSpace
  not list it: the app opens where
  `window.json` says it was, so the script writes the bottom right corner
  of the screen there, one point of the window showing, which is where
  AeroSpace itself keeps a hidden workspace's windows. The app takes the
  place only together with the `display` id it wrote itself (read from the
  user's `window.json`, never written), and only inside the screen: a
  place outside it is ignored and the window opens in the middle. It
  takes no focus. `open -n` left the app stopped (`ps` state `T`), with a
  process to remove by pid.
- The app draws no frame while minimized, so `shot` then repeats the last
  one; in the corner it draws every frame. `do window.minimize` is refused
  for that reason, with the commands that reach outside the preview
  (`app.update`, `app.update_core`, `app.quit`, …).
- Launch the app with `env -i`: a worker's `HC_TERMINAL_ID` and
  `HC_TERMINAL_SOCKET` name the user's core. A core of one's own is
  `HC_SESSION=<name>` with `XDG_STATE_HOME`, started with `SSH_CONNECTION`
  set (see "Testing `corgi daemon`"); `hc server status` starts a stopped
  core too.
- A folder under `target/` is inside Corgi's own repository to `git`, so
  the made-up projects are repositories of their own there, and the folder
  in no repository is outside the checkout (`/tmp/corgi-ap-….files/notes`,
  with no folder beside it: `corgi projects` offers a space's neighbours as
  "nearby").
- `herdr-app/install.sh --mod-only` writes no `config.json`, and a mod
  without one finds the user's `corgi` on `PATH`: the script writes the
  file after each install, which reloads the mod once more.

A status from a private core's live test
(see "Testing on hc") shows agents, a MERGE tag and the daemon line; stop
that test's daemon, then its core, for the daemon warning and the
`herdr-core not running` badge. Never open the app window (`herdr-app` with no
command) from an agent; it takes over the user's screen
(`scripts/app-preview` is the one way to open one). In a mod, a
`.when(cond, fn)` callback must return the element it was given, and text
for one line goes through the mod's `oneLine`, since a `\n` starts a second
line even in a truncated element. A click goes to every element under the
pointer, up to the row: a button inside a clickable row calls
`cx.stop_propagation()` in its `on_click`, or the row's click runs too.
`herdr-app` exits 2 (`no Herdr window`) when the app is closed, and a closed
app can leave its `herdr-app.sock` behind: to tell whether the window is
open, test whether the socket accepts a connection, not whether it exists.

To try the installer and `corgi app-layout` for real without the user's app
home, give them a scratch one holding copies of the shipped `layouts/*.json`
and `installed.json`, and a scratch state directory, so that nothing of the
run can land in Corgi's real state:
`XDG_STATE_HOME=<scratch>/state sh herdr-app/install.sh --mod-only --home
<scratch>/app` (`--uninstall --home` removes only what is in that home;
an install without `--mod-only` still installs the user's daemon and
OpenCode plugin). It checks the mod with the real `herdr-app check` and
changes the layout with the worktree's `target/release/corgi`; with no
window on that home the shipped `main` is cloned to `corgi` by hand
(`layout.clone` needs the window). `herdr-app check` runs the Projects
mod's first frame for real, `hc machine ls` included, and with a scratch
`XDG_STATE_HOME` that starts a herdr-core of its own on it (a launchd job,
`<scratch>/state/herdr-core/default/`), which outlives the install: stop it
with `env -i HOME="$HOME" USER="$USER" PATH="$HOME/.local/bin:/usr/bin:/bin"
XDG_STATE_HOME=<scratch>/state hc server stop`, after `hc server status`
in the same environment named the scratch core's id (its `core.json`) and
a pid that is not the user's core's, and check that pid is gone. Without
`env -i` a worker's `HC_TERMINAL_SOCKET` names the user's core. The
preview window is the place to see
the real `layout.clone`: `do layout.switch --name main`, delete its home's
`layouts/corgi.json`, and `start` again. Putting a mod or a
layout into the user's real `~/.config/herdr-app` from a worktree, even to
look at it, is refused by the permission rules here: look at it in the
preview window instead.

A terminal started with `hc run --bg --keep --label herdr.space=<new id>
--cwd <dir>` shows in the app as a new space without the window switching
to it, which `herdr-app do space.new` would do: use it for a scratch shell
that `corgi open --terminal` or `corgi supervisor --terminal` should start
in. Killing its terminals closes the space, at once when the last one is
killed (a space with another terminal in it stays); the app keeps it in its
`recent` list, which is the app's own. `hc rm` right after `hc kill`
worked when tried (`corgi close` still waits for the terminal to finish).

`corgi status --json` only reads, and asks `hc` nothing unless its core's
socket accepts a connection, so it may be run on the user's real core and
state. Never run `corgi merge` against a real project; its tests use scratch
repositories and a fake `hc` script.

The Projects list's `⏸ Agents` runs `corgi pause --json` and `▶ Agents`
`corgi resume --json` (`src/commands/pause.rs`, `src/hc/pause.rs`).
Never run either on the user's core: a pause stops their working agents,
and while it holds any agent their daemon types nothing into a supervisor.
Resume gives each agent it starts `pause::CARRY_ON` as its next prompt,
appended to the stored resume line (Claude Code, Codex) or typed once the
agent is up (OpenCode); the `corgi.resume` label itself stays the plain
line, since the daemon types it after a core restart and those agents were
not stopped mid-turn.
`hc/pause/tests.rs` drives both against a fake core that acts as hc does,
`tests/open.rs` the real binary against the fake `hc` script, and
`waker/hc/tests.rs` the daemon's holds; a live try uses a private core
(below) with fake agents: a program that is not a shell (hc's foreground
is the interpreter's name, and a `sh` script reads as a shell in front),
reports `state=…:app=claude-code` (OSC 7501), takes Esc in raw mode and
exits 0 on `/exit`, and terminals labelled as Corgi's launch labels them,
`corgi.resume` included. What hc does there: an agent that is its
terminal's program (a worker) finishes the terminal when it exits with a
code, `keep` or not, and hc keeps a finished terminal and its labels across
`hc server stop` and `start` until `hc rm`; a new terminal may take a
finished one's name. `hc server restart` keeps the programs running: to
make a kept terminal lose its program, `stop` the core and `start` it. In
the preview window, `fake/pause.json` and `fake/resume.json` (with
`fake/pause.delay`) are what the canned corgi answers, and `status.json`'s
`paused` and an agent's `"state": "paused", "paused": true` are what the
list shows.

A space's icon popup (`avatar`, `iconPopup` in `projects.js`) is a
`Popup` from `gpui-base` anchored to the icon: the app paints its content
above the window and keeps it inside it, and the content's own
`on_mouse_down_out` and `on_key_down` close it. The app has a file picker
for mods (`pickFiles`) and takes files dropped from the Finder
(`on_drop`); `image()` draws only a path relative to the app's home (see
"The media mod"), so a picture is copied into `corgi/icons/` there, under
a new name each time, since the app keeps an image it drew by its path. In
the preview window, reach the popup from a preview-home copy of the mod
whose command loop calls `this.toggleIcon(w, this.git[where(w, panes())],
cx)` for a space `w`, then `this.setColor("ansi5", cx)`,
`this.takePicture(<path>, cx)` or `this.resetIcon(cx)`; a symbol is
`this.iconSymbol.set_value(…)` with `this.setIcon(this.iconFor.key, {
symbol })`. A new space on a made-up project's folder (`hc run --bg --keep
--label herdr.space=<id> --cwd <dir>`) after `hc kill` of its old one's
terminals shows what comes back with a repository.

The Projects list also reads the Corgi of each other machine the window
shows (`exec(…, { on })`, see RECIPE.md "How it behaves"): it runs merge,
close and pause there, so every such call passes the worker's machine, and
this computer's calls pass no `on` at all. In `scripts/test-app-mods.mjs`,
`w.machineList` is what `hc machine ls` lists, `w.calls` keeps each
program's options, and `labWindow` is a window with a second machine. To
see another machine live, give the preview's core one that is a private
core on this Mac, never the person's core or their machines list:

- A scratch home (a short `/tmp` link, for the socket path) whose
  `.local/bin` holds links to `hc` and `herdr-core` (`hc machine add`
  checks for `herdr-core` there, `command -v herdr-core` else
  `~/.local/bin/herdr-core`) and a canned `corgi` printing a status whose
  terminals are that core's.
- A `--via` wrapper that runs its last argument as `sh -c` under `env -i`
  with that `HOME`, a `PATH` starting at its `.local/bin`, `HC_SESSION=lab`,
  an `XDG_STATE_HOME` of its own and `SSH_CONNECTION` (as in "Testing
  `corgi daemon`"). Start that core and its fake agents (`--label
  herdr.space=…` makes the machine's spaces) in the same environment,
  then `hc machine add --via <wrapper> --name lab --session lab` with the
  preview's environment (the script's `hcp`). `exec --on lab` then runs in
  the scratch home, so the mod finds the canned `corgi` on `PATH` there.
- Afterwards `hc machine rm lab` on the preview's core, `hc kill` and `hc
  rm` lab's terminals by address, `hc server stop` lab's core and check its
  pid is gone: `hc server status` starts a stopped core again.
- Lab's rows are under "This computer"'s in the window, which takes no
  scroll from a script: a preview copy of the mod that adds `null` to
  `this.folded` folds this computer's.

### The terminal panel

A column `corgi-terminal` in `panel-body` (decision 2026-11-16): the
`terminal` view over a block `corgi-terminal-body`, which shows the shell
of the focused agent's folder, `{"terminal": "t9"}`. `shells.js` says how
it works; what its choices rest on, seen in the preview (2026-11-16):

- A shell is `hc run --bg --keep` with the login shell (`$SHELL -l`; `hc
  run` with no program starts the core's `$SHELL`, `/bin/sh` in the
  preview, whose core has `SHELL=/bin/sh`), labelled `corgi.shell=panel`
  and `corgi.shell.dir=<folder>`. The labels are the tracking, read by the
  mod (`terminals()` gives labels and `state`) and by `corgi close`
  (`hc ls --label`); there is no file of the mod's to keep in step.
- Showing another shell is a change of the block's `terminal` in the
  layout's file: the window shows the new one at once and keeps
  `hidden`, the stack's `active` and sizes, which live by id in
  `layouts/.state/<layout>.json`. The mod writes the file with
  `writeTextFile(path, text, expected)`, the app's compare-and-swap,
  rewriting the body block alone; no `layout.set`.
- When a block's terminal ends, the app deletes the block from the file
  (and keeps the terminal `finished` until `hc rm`); the mod puts the block
  back and removes the finished shell.
- `terminal.keep --place tab` of a terminal a block shows gives it a tab in
  the shown space but leaves it in the block too; To tab takes it out of
  the block, relabels it `corgi.shell=tab` and hides the panel.
- The tab bar's `syncPanel` restores each space's own panel when the
  space changes, and Corgi's list lines add the terminal panel to the
  panels it remembers, so the panel stays in the space it was opened in
  (decision 2026-11-17). Lines of 2026-11-16 also made it every new
  space's choice while it showed (`this.panels[now.id]`), and with
  shells started on focus every agent clicked got one; a reinstall
  replaces the marked block, which takes that line out of a live copy.
- No shell starts by itself: a look starts one only on `shells.js`'s
  `asked`, set by Open shell, New shell, the switch, and `watch()` seeing
  the panel show in the space where it was seen hidden for 400 ms or
  more (the Terminal button; the tab bar's restore on a space change
  hides it for a frame at most). `watch` also runs on the Projects list's
  250 ms timer, since the header's may not run while the panel is
  hidden. A Node test of it sets `Date.now`.
- The header's timer follows the focus every 500 ms while the panel shows;
  hidden, it writes and starts nothing.
- The Worktree | Project root switch is kept per agent folder (`rooted` in
  the shared `corgi.terminal`, keyed by `home`), never as one `kind` for
  the panel: the body block and that state are one for every space, so a
  global "root" put the project root's one shell in every worker's panel,
  in every space, and outlived restarts (2026-11-17: "opening it for a
  second worker shows the first worker's shell"). For a "wrong shell"
  report, read `corgi.terminal` in the app home's `shared.json` first
  (`kind`, `agent`, `home`, `dir`, `address`): it says which folder the
  panel took and why.
- End shell (`endShell`) ends the shown shell as
  `corgi close` does: `hc kill`, which answers once the terminal finished
  (its background jobs end too), then `hc rm`, which refuses a live
  terminal (`kind: "live"`), so a removal hc refuses that way is tried
  again, paced by the view's `cx.sleep`. The shell is in `ending` from the
  click on, which `panelShells` skips, since `terminals()` may list it
  live a moment longer (else the `>_` mark and a look would bring it
  back), and the body is given the hint before the kill, so the app has
  no block of an ending terminal to take out; when that write loses, the
  app takes the block out and the next look puts it back. It always
  asks: hc's `foreground` (`hc get`) is the shell itself at its prompt
  with a background job running, so "idle" cannot be told.

To look at it: `do layout.select --stack panel-body --child
corgi-terminal` and `do layout.show --id panel` (the button's two
commands) with an agent focused (`do agent.focus --terminal t2`). The
switches are reached by a preview-home copy of `projects.js` whose command
loop calls `shells.js`'s `setKind("root")`, `setFollow(false)`,
`moveToTab()`, `newShell()` (Open shell and New shell) and `showShellOf("t3")` (each followed by
`follow()`), under names without a dash (`do corgi.termroot`). End
shell's card is the header's (`this.askEnd(address, cx)`, `this.end(cx)`,
`this.confirm = null` for Cancel), which takes no mod command while the
list's loop has them: the loop `setShared`s the command, and a 100 ms
timer in a preview-home copy of `terminal.js` acts on it with its own `cx`. A shell's
address is in `hc ls` on the preview's core (`hcp`, as `sh-<folder>`), and
`hc send <address> -- '<command>'` runs a command in it. To try `corgi
close` there, give a fake worker Corgi's labels first (`hc label t2
corgi.role=worker corgi.project=<fake/alpha>`, its agents have none) and
run `target/release/corgi close <name> --project <fake/alpha> --json`
with the preview's `HC_SESSION` and `XDG_STATE_HOME` under `env -i`; it
removes that fake worktree, and the next `start` makes it again on the
branch the close kept. Gruvbox light and dark: copy
`~/.config/herdr-app/themes/gruvbox-*.json` into the preview home's
`themes/` and set the layout state's `theme` (see "The preview window").

### The Jenkins mod

`herdr-app/mods/jenkins/` is a mod of its own, not part of Corgi's layout:
it needs no `corgi`, `herdr-app/install.sh` does not install it (its own
`install.sh` beside it does, into a named app home), and it may move to a
repository of its own, so keep it free of anything of Corgi's. Its
`README.md` is written for its users. It reaches Jenkins with the app's
`fetch` and an API token alone (`api.js`); the token is kept in
`jenkins/settings.json` of the app's home, mode 600, and must never reach
the repository, a log, a screenshot or a report. Before handing off a
change to it:

```bash
herdr-app check herdr-app/mods/jenkins
node herdr-app/mods/jenkins/tests/test.mjs
shellcheck herdr-app/mods/jenkins/install.sh
```

The test runs the mod under Node, with stand-ins of its own as
`scripts/test-app-mods.mjs` has, against `tests/fake-jenkins.mjs`: a
made-up Jenkins on a local port with canned jobs, logs that grow, a crumb
issuer and two users (`jane:fake-token` may build, abort and answer an
input step, `viewer:viewer-token` only reads). Two `team-prod` builds wait
at an input step (`alarm-notify_master` #12 asks nothing, `exporter_master`
#41 asks three values), with `wfapi/pendingInputActions` and the step's
`proceedEmpty`, `submit` and `abort`; a step's id is as Jenkins makes one
for a step that names none, the MD5 of its message with a capital first. **Never trigger, abort or change
anything on a real Jenkins**; a real one is only ever read. To look at the
mod, use the preview window with the fake server, never a real token (a
screenshot would show its settings):

```bash
node herdr-app/mods/jenkins/tests/fake-jenkins.mjs 48765 &   # stop it by its pid afterwards
scripts/app-preview start
home="/tmp/corgi-ap-$(id -u)-$(pwd -P | tr -d '\n' | cksum | cut -d ' ' -f 1)/home"   # the home start printed
HERDR_APP_BIN="target/app-preview/app.noindex/Herdr Preview.app/Contents/MacOS/Herdr" herdr-app/mods/jenkins/install.sh --home "$home" --panel right --layout corgi
mkdir -p "$home/jenkins"
printf '{"url":"http://127.0.0.1:48765","user":"jane","token":"fake-token","folders":"team-dev, team-prod"}\n' >"$home/jenkins/settings.json"
sleep 1                                                      # the app sees a new mod folder a moment later
scripts/app-preview shot jenkins                             # or, without --panel: do tab.new --name Jenkins --mod jenkins
```

`--panel right` puts the mod into the layout's right-hand panel (decision
2026-11-11): one more child of the stack `panel-body` inside the column
`panel` under the tab bar, after Files, Changes and herdr-gitlab's GitLab,
so opening it leaves the tab bar's width and buttons as they were (a block
of its own at the end of the root row, as before, narrowed the whole `work`
column). The child is `{"id": "jenkins-panel", "content": {"mod":
"jenkins", "props": {"panel": true}}}`: `props.panel` makes the mod draw the
card Files, Changes and GitLab draw there (`bg(background)`, `rounded(10)`,
a `border` border; its own 42 px header) and marks the block as the
installer's. Not the id `jenkins`: the app keeps a block's `hidden` and
`size` by id in `layouts/.state/<layout>.json` after the block left the
layout, and the old root-row block `jenkins`, hidden by its button, hid a
stack child of that id (seen in the preview: the button lit, Files shown).
A rerun moves an old root-row block (`props.panel`, outside the stack) into
the stack. The installer edits the layout with
`python3`, as it is a shell script with no JSON parser of its own
(`install-layout.py` beside it, not copied into the mod); its test
(`tests/test.mjs`) runs it on scratch layouts. `--panel right` also puts a
Jenkins button into the tab bar the layout's `tabs` block shows: Herdr's
`tabs` (read-only, no extension point) is cloned by hand to
`mods/tabs-jenkins` (asset paths rewritten, `cloned_from`, and a first line
with the hash of what was cloned, by which `--panel off` and `--uninstall`
tell a copy still as cloned, which they point the layout back from and
remove, from one another installer changed, which stays), and a copy
(herdr-gitlab's `tabs-gitlab`) is edited in place. Either way two places
change, each between marker lines: the tab bar's `this.syncPanel(…,
enabled);` call is replaced by one whose list adds `jenkins-panel` while
the stack has it (so the stock `syncPanel` remembers it per space), with
the call as it was kept after `// was: ` for `--panel off` to put back
byte for byte, and a `panelButton("jenkins-panel", …)` goes just before
`.when(w?.buttons, …)`, which gives the stock behaviour (select and show,
or hide when it shows; lit only while it shows). Not the `const enabled`
line: herdr-gitlab's `install.py` finds that line by its exact text and
`str.replace`s every copy of it, so one kept in a `was:` comment would be
rewritten too and the tab bar left with two `const enabled` (the test's
`herdrGitlab` does what it does, after the Jenkins install). An older install's button (a `layout.toggle` of
the root-row block) is replaced between its markers; an unmarked Jenkins
button is left alone and not doubled. Every edit is worked out and
`herdr-app check`ed before anything is written. The test's tab bar is a
stand-in (`STOCK_TABS`, with the real `syncPanel` and `panelButton`) that
the test runs as the app would (`tabBar`), as CI has no app home: when
Herdr's `tabs` changes, check a scratch home holding a copy of the real
`mods/tabs`. A narrow panel is `do layout.resize --id panel --px 280` (the
column's minimum); opening it from a script is `do layout.select --stack
panel-body --child jenkins-panel` and `do layout.show --id panel`, what the
button runs. The tab bar restores the panel a space had open when its copy
reloads, so take a "closed" shot after `do layout.hide --id panel`. The
preview's app copy shows its own "Herdr … are ready" update toast over the
bottom right corner, where the panel's footer is, and no command dismisses
it.

Popups (`alerts.js`): a listed job's build that ends or starts to wait at
an input posts a `notify`, found by the list and stage reads in
`data.js`'s shared store, so one read makes one popup whatever the
number of copies. Seen in the preview (2026-11-16): a stack child that was
shown once keeps its timer while its column is hidden or another child
shows, but one never shown never starts, and a mod command reaches only a
copy on screen (a hidden panel, or one behind Files, got no
`jenkins.<command>`; its `run()` of an app command works);
`nextCommand()` gives the command's name alone, without `run`'s args,
and a name such as `jenkins.show-12` arrives whole (`show-12`). So the
panel works as GitLab's does, with no block of its own for the popups
(decision 2026-11-16; an earlier version's floating `jenkins-watch`, which
each installer action now takes out): while hidden it reads only the
settings' lists and their running builds' stages, every 3 minutes or every
minute while a build runs or waits (`HIDDEN_*`), and popups begin once it
has been shown after the app starts. A popup it posts while shown runs
`jenkins.show-<n>`, the build kept in the store under `n`; one it posts
while hidden runs the one layout command that brings it nearest
(`showStep`: `layout.select` of it, else `layout.show --id panel`) and
leaves `store.pending`, so the panel that shows within `PENDING_FOR` goes
to that build, after showing its column itself when the click only
selected it (`clicked`). The toast mod's default popup stays about 6 s.
`POST /__fake/run?job=…&result=…&ms=…` (`&paused=Approve`) on the fake
starts a build for a popup; the preview takes no clicks, so `do` the
popup's action (log it from a preview-home copy) to click it.

The window takes no clicks, so a view behind one (a job, a log, the build
form, the abort question) is reached as for the Projects list: in the
preview home's copy of `main.js`, add commands to the `nextCommand` loop
that call what the click calls (`this.show({ kind: "job", place })`,
`this.pick(place, n, cx)` (a build's stages), `this.show({ kind: "stage",
place, number, stage: { id, name, nth } }, cx)`, `this.wholeLog(cx)`,
`this.fold(place, cx)` (a heading), `this.askBuild(place, cx)`,
`this.build(cx)`, `this.askAbort(place, n, cx)`, `this.abort(cx)`; for an
input step, `p = this.pendingOf(place, n)` once the job view has read it,
then `this.proceed(place, n, p[0], cx)` (its form, when it asks for
values), `this.submitInput(cx)` and `this.askAbortInput(place, n, p[0],
cx)`; a place
is `{ path: "/job/team-dev/job/api_master", label: "team-dev/api_master" }`;
the fake's stage ids are `4`, `29`, `54`, `79`), then `do
jenkins.<command>`. Installing again replaces that copy. What the
app's script engine has and lacks, found there: `fetch` gives a response's
`status`, `ok`, `url`, `text()` and `json()` but no headers (so a console
log is followed by counting the bytes read, not by `X-Text-Size`), follows
a redirect after a POST, and rejects when the host does not answer; there
is no `TextEncoder` (`util.js` encodes UTF-8 itself) and no `process.env`;
`writeTextFile` replaces a file and keeps its mode. A block's `props`
(the panel's `{ "panel": true }`) reach the mod through `props()` from
`herdr`; `init`'s first argument is `null` (seen in the preview by drawing
both into the header), so the test calls `init(null, …)` and its stand-in
`props()` gives `w.props`. In the preview's dark theme `background`
(#17191d) and `chrome` (#101114) are hard to tell apart by eye: compare a
shot's pixels (`sips -s format bmp` gives bytes Python reads without PIL,
which is not installed) rather than trusting a look. Which headings are
folded is kept with `setShared("jenkins.collapsed", …)`; the test's
stand-in for `herdr` keeps `shared` per world.

What the mod reads goes through `data.js`'s `store`, one for every copy (the
app shares a mod's modules by its copies, as `mods/corgi/data.js` does):
each thing read (a list, a job, a build's stages, a job's runs, who the
token is, a build's log) is an `Entry` that knows when it was read and how
its reads failed, and is read when it is due by its own times, so copies
ticking on their own timers read it once. A copy's view (stack, folds,
whether it follows a log) stays its own. A failure backs that read off (10,
30, then 60 s, never sooner than its usual time); one that may pass (no
answer, a 5xx, 408, 429, `READ_LIMIT` without an answer) stays quiet, a dim
`Last read … ago` line, until `QUIET_FAILS` failures or `QUIET_MS` of
failing; 401, 403, 404 and a wrong URL show at once. The app's `fetch` has
no timeout and the mod no `setTimeout`, so a stalled read is given up on
when a tick finds it older than `READ_LIMIT`, and its late answer dropped
by its sequence number. In the test, `start(w, module)` with the same
`module` name shares the store, as the app's copies do; any other start
gets its own. `fake.fail({ mode: "refuse" | "stall" | "status", status,
count, path })`, `recover()` and `release()` make the fake fail (`POST
/__fake/fail?…` and `/__fake/recover` from outside); a test that stalls a
read cannot `settle()` while it is held, so it fires the timers with
`mod.poke()` instead.

What the real Jenkins (2.479, read on
2026-11-11) serves, for when the fake needs to follow it: Pipeline Stage
View (`<build>/wfapi/describe`, `<job>/wfapi/runs`, ten runs) but no Blue
Ocean (`/blue/rest/…` is 404). A stage's status is `SUCCESS`, `FAILED`,
`ABORTED`, `IN_PROGRESS`, `PAUSED_PENDING_INPUT` (the prod jobs' approval
stage) or `NOT_EXECUTED`, with `error.message` when it failed or was
aborted; stages not started yet are not listed, and a failed build lists
none after the one that failed. An input step aborted shows as its stage
`ABORTED` with `Rejected by <name>`. Whether a list's running builds wait
at an input is read from their `wfapi/describe` (every half minute), never
from the list, and `<build>/wfapi/pendingInputActions` (`[]` once
answered) only for a shown build that waits;
`herdr-app/mods/jenkins/tests/fixtures/real-input.json` holds a real
answered Release Notes input, read when none was waiting, so the waiting
shapes (and an input's parameters) follow the plugin's documented ones,
not a real server's. A stage node's own `wfapi/log` is empty and
a step's is HTML, so the mod cuts a stage's log out of the console. With
`curl`, pass `-g`: a `tree=…[…]` query is otherwise taken as a glob.

### The media mod

`herdr-app/mods/media/` is a mod of its own as the Jenkins mod is (decision
2026-11-12): no `corgi`, its own `install.sh` (`--home`, `--folder`,
`--panel right`, `--layout`, `--panel off`, `--uninstall`), a `README.md`
for its users with the text they paste into their agents' instructions,
and nothing of Corgi's. Agents copy a file into a drop folder
(`~/.local/share/herdr-media`, `media/settings.json` of the app's home
names another) and the mod shows it; `items.js` is what it decides,
`store.js` the drop folder, the history and the toasts, one for every copy.
Before handing off a change to it:

```bash
herdr-app check herdr-app/mods/media
node herdr-app/mods/media/tests/test.mjs
shellcheck herdr-app/mods/media/install.sh
```

`herdr-app check` draws the first frame alone, the empty panel, so it never
reaches `big()` or `row()`: after changing them, check a scratch copy of
the mod (outside the repository) whose `render` draws them for made-up
items (a picture, a video without a preview), which fails on a builder the
app lacks.

The test runs the item logic alone, the mod with stand-ins whose `exec`
runs the real `sh`, `cp`, `mkdir`, `rm`, `head`, `mv` and `test` on scratch
folders (`ffmpeg`, `magick`, `qlmanage` and `open` are fakes), and
`install.sh` on scratch homes, the Jenkins mod's installer and Corgi's tab
bar lines beside it. Its `w.drops` gives each file a later mtime: Linux
stamps files written within a few milliseconds alike, and the listing's
oldest-first order then falls back to their names. The panel draws small
stills (`thumb`, `large`), never a large or moving original (2026-12-02: it
had the app decode every original, for 56×40 rows too, the suspected,
unmeasured, cause of a lagging window); the
stand-ins cannot tell whether `ffmpeg` and `magick` take the arguments
(`stillArgs`, `magickArgs`), so run them on real files after changing them.
The scan lists the folder in `sh` since the app's `fs/promises` has no
`stat`; it starts no program per file. What the app does, found in the preview window: `image()` draws only a
path relative to the app's home (an absolute one, even inside it, draws
nothing), so each picture is copied into `media/items/`; `fs/promises`
reads only under the home folder and writes only under the app's home
(`exec` is not limited), and agents may not write into the app's home, so
the drop folder is outside it; an animated GIF, WebP or PNG is drawn as its
first frame (two shots of the window a few hundred milliseconds apart: a
`.frames` text changed, the picture did not); a stack's child that was
never shown never starts, so `--panel right` also puts a floating block
`media-watch` (`props.watch`, it draws nothing) on the layout's root, which
watches the folder and gets `media.show` from the toast's click (a mod
command reaches shown copies only, and a hidden panel is not one; a mod's
`run("media.show")` reaches it); `layout.show` of a stack's child does not
show its column, so `media.show` runs `layout.select` and `layout.show
--id panel`; `on_size_change` gives the size on screen while `w()` and
`h()` are scaled by `settings().zoom` (1.1 in the preview). The tab bar's
lines go in as Corgi's do: the list line above `this.syncPanel(` and above
any comment lines and other installers' marked lines over it, its end
marker on the code line itself so that Corgi's walk up over comments stops
there, and the button before `.when(w?.buttons,`; when both are there
already they are replaced in place. To look at it, install it into the
preview's home with a drop folder of the preview's own, never the real one:

```bash
scripts/app-preview start
home="/tmp/corgi-ap-$(id -u)-$(pwd -P | tr -d '\n' | cksum | cut -d ' ' -f 1)/home"   # the home start printed
HERDR_APP_BIN="target/app-preview/app.noindex/Herdr Preview.app/Contents/MacOS/Herdr" herdr-app/mods/media/install.sh --home "$home" --folder "${home%/home}/drop" --panel right --layout corgi
cp shot.png "${home%/home}/drop/" && printf 'A caption\n' > "${home%/home}/drop/shot.txt"
scripts/app-preview do media.show                            # what the toast's click runs
```

The window takes no clicks: Clear all, behind its question, is reached by
a preview-home copy of `main.js` whose command loop calls `store.clear()`.

### The Jira mod

`herdr-app/mods/jira/` is a mod of its own as the Jenkins mod is (decision
2026-11-17): no `corgi`, its own `install.sh` (`--home`, `--panel right`,
`--layout`, `--panel off`, `--uninstall`, `--forget`), a `README.md` for
its users, nothing of Corgi's. It reaches Jira Server or Data Center with
the app's `fetch` and a personal access token (`Authorization: Bearer`,
`api.js`), kept in `jira/settings.json` of the app's home, mode 600, which
must never reach the repository, a log, a screenshot or a report. Before
handing off a change to it:

```bash
herdr-app check herdr-app/mods/jira
node herdr-app/mods/jira/tests/test.mjs
shellcheck herdr-app/mods/jira/install.sh
```

`check` draws only the settings form (no settings in a fresh home): after
changing a view, check a scratch copy (outside the repository) whose
`init` fills the store with made-up entries
(`this.src.entry(kind, key).succeeded(data)`, and the forms made by
`askComment` and `askWorklog`) and whose `render` draws every `render…`
view one after another; a bogus builder put into one of them must make
that check fail, or the copy does not reach it.

The test runs the mod under Node with stand-ins as the Jenkins mod's does,
against `tests/fake-jira.mjs`: project `DEMO`, Scrum board 7 with sprint
41 (64 issues, served 50 at a time, so the list reads two pages), Kanban
board 8 (which, as an older Jira's, does not say where it lives), another
team's Scrum board 6 of project `OTHER` (listed first for `DEMO`, sharing
sprint 41 with two issues of its own), issues of both projects in no
sprint (`startFakeJira(0, { backlog: n })` adds n more), transitions with one (`Approve`) whose screen requires a
resolution, and two tokens (`fake-token`, Jane Doe, may act;
`viewer-token` only reads; an assignment it may not make is 401, as Jira
Server answers one). `assign`, `comment` and `move` (and `POST
/__fake/assign|comment|move?…` from outside) are other people's doings, for
the popups. The installer's cases run it beside the Jenkins and Media
mods' installers and Corgi's tab bar lines. A test that leaves a read
stalled (`fake.fail({ mode: "stall" })`) must not `await settle()`, which
never ends while the read is held: it clicks with `mod.press(id)`, which
does not wait, and fires the timers with `mod.poke()`. **Never transition, assign,
comment or log work on a real Jira**; a real one is only ever read (a
brief may permit a read-only check with the person's token from `zsh
-ic`; print counts and timings, never issue contents).

What its choices rest on:

- The list has three sections, each issue once, in the first that has it
  (`util.js` `sections`): the sprint as the board shows it, the token
  user's other open issues, the other open issues of the board's project.
  The lower two wait until the sprint's issues are read or have failed
  (`shownAbove`), so no issue shows below first and moves up.
- The list reads a sprint with `/rest/api/2/search?jql=filter = <the
  board's filter> AND sprint = <id> ORDER BY Rank ASC`. The filter's id
  comes from `board/<id>/configuration`, read once with the board. `sprint
  = <id>` alone is every board's view of the sprint at once: on a real
  Jira (2026-11-20) one active sprint held 496 issues of 18 projects, of
  which the configured board shows 37, all of one project. The search is
  used, not the agile API's `sprint/<id>/issue`, for its speed (2026-11-17,
  449 issues: 5 s per 200 against 0.3 s for all); the agile API's
  `board/<id>/sprint/<id>/issue` is the fallback when Jira refuses the
  configuration.
- That real Jira (Server 11.3) gives a board no `location`: a project's
  board cannot be told from another team's there (`pickBoard` falls back
  to the first Scrum board), and a board given by id gets its project from
  `board/<id>/project`. Test both shapes: the fake's boards 6 and 7 have a
  location, board 8 has none.
- An entry of a sprint's issues is kept by board and sprint
  (`sprintKey`): two boards show different issues of one sprint.
- The token user's issues are read every 2 minutes and the project's every
  5 (up to 1000, a line says when capped), but every minute while failing
  (`pace`): a failed read waits at least its usual time, and an error that
  stays five minutes after Jira is back reads as broken.
- Its tab bar lines go in as the Media mod's do: a list line above
  `this.syncPanel(…)`, which stays as it was, and the button before the
  window buttons. So Jira, Jenkins and Media install in any order, each
  into the copy the others made: the Jenkins installer replaces the
  `syncPanel` line itself, and a second installer doing the same would no
  longer find the line it looks for.
- Board, sprints and issues are read as a chain (each good read's `then`
  starts the next), so a first look needs no second tick.
- The Jenkins mod's "Reading… forever" (be30b19 era: hidden decided from
  `layout()`, reads skipped, and a read past its limit expired only when
  asked again) is avoided twice over: hidden, the view's own reads go on
  every `HIDDEN_EVERY` (10 min) and a thing never read is read at once; and
  `Entry.expire` runs wherever an entry is looked at, `render` included, so
  a stalled read turns into an error on screen after `READ_LIMIT` (30 s)
  without another read being asked. With nothing read yet, any failure
  shows at once (`loud`); the quiet "Last read … ago" is only for data
  already shown.
- The popups come from one read, `assignee = currentUser() AND updated >=
  -<n>m` with `expand=changelog` and the `comment` field, every minute
  while the panel shows and every three while hidden (no watcher block);
  `alerts.js`'s `Watch` counts history entries and comments made after its
  first read, by someone other than the token's user, once each.
- The search field (2026-11-24) is each copy's own (`this.search`), not
  the store's: Enter runs it (`runSearch`), and only the answer of the
  last one begun is taken (`searched`, as `Entry.seq`); one past
  `READ_LIMIT` is given up (`expireSearch`). Its results replace the
  sections while the list stays the view under the stack, so the periodic
  reads go on (the sprint at `BEHIND_EVERY`) and an issue's back arrow
  comes back to them. The sections' scroll is a `ScrollHandle` of the
  view (`listScroll`), so it outlasts frames that draw results instead.
  Keys are looked up with `issue/<key>` (404: not there), never put into
  JQL, where a key that does not exist is a 400 on Jira Server. The words
  go through `textJql` (util.js): escaped for Lucene, then quoted for
  JQL. The fake's `text ~` matches whole words of summary, description
  and comments, and refuses any Lucene character left unescaped and any
  JQL escape but `\\` and `\"`, so a quoting slip fails the tests. Not
  checked on a real Jira: what it answers to a query of stopwords alone
  (`the`), which the fake answers with no hits.
- Seen in the preview (2026-11-17): `herdr-app do jira.open-DEMO-101`
  arrives (capitals and dashes are fine; `keyOf` takes any case). With no
  copy shown the app refuses the command (`unknown command … need the mod
  loaded`); `layout.select --stack panel-body --child jira-panel`, `layout.show
  --id panel` and then the command, sent at once one after another, open
  the issue. Another mod can instead `setShared("jira.open", { key, at:
  Date.now() })`, which the panel takes up on its tick, hidden or not.
- Also seen there: a toast the hidden panel posted (behind its hidden
  column, every three minutes) carries `layout.show --id panel`, and
  running it opened the panel on that issue. In a 280 px panel the issue
  header's status pill gives way (it is cut), so the bell, refresh and
  browser buttons keep their place.

To look at it, as for the Jenkins mod:

```bash
node herdr-app/mods/jira/tests/fake-jira.mjs 48766 &        # stop it by its pid afterwards
scripts/app-preview start
home="/tmp/corgi-ap-$(id -u)-$(pwd -P | tr -d '\n' | cksum | cut -d ' ' -f 1)/home"   # the home start printed
HERDR_APP_BIN="target/app-preview/app.noindex/Herdr Preview.app/Contents/MacOS/Herdr" herdr-app/mods/jira/install.sh --home "$home" --panel right --layout corgi
mkdir -p "$home/jira" && printf '{"url":"http://127.0.0.1:48766","token":"fake-token","board":"7"}\n' >"$home/jira/settings.json"
scripts/app-preview do layout.select --stack panel-body --child jira-panel && scripts/app-preview do layout.show --id panel
scripts/app-preview do jira.open-DEMO-101
```

The views behind a click (the status choices, the confirm cards, the
forms, a search) are reached by a preview-home copy of `main.js` whose
command loop calls what the clicks call (`this.query.set_value(…)` then
`this.runSearch(cx)`, `this.clearSearch(cx)`, `this.show({ kind: "status", key }, cx)`,
`this.askTransition(key, transition, cx)`, `this.transition(cx)`,
`this.askAssign(key, cx)`, `this.assign(cx)`, `this.askComment(key, cx)`
then `this.form.body.set_value(…)` and `this.sendComment(cx)`,
`this.askWorklog(key, cx)` then `this.form.time.set_value(…)` and
`this.logWork(cx)`); `this.readWatch(cx, { force: true })` reads for the
popups at once, so a toast can be caught in a shot. Saving that copy
reloads the mod and so starts the popups' baseline again. To click a toast
posted while hidden, have the copy append each toast's action to a file
(`exec("sh", …)`) and `do` it when it appears.

### The Deploy mod

`herdr-app/mods/deploy/` is a mod of its own as the Jira mod is (decision
2026-12-10: a Herdr mod panel, not a board window): its own `install.sh`
(the Jira installer's, renamed: `--home`, `--panel right`, `--layout`,
`--panel off`, `--uninstall`, `--forget`; its tab bar step also clones
Herdr 0.1.21's `sheet-tabs` to `sheet-tabs-deploy`, besides `tabs` to
`tabs-deploy`: every file of it, its asset paths and its overlay of itself
renamed, and the lines use its `findNode`), a `README.md` for its users with
the text they paste into their agents' instructions, and no employer's
name: everything about a project is in its workflow file,
`~/.config/corgi/deploy/<project>.json`, outside the repository
(`examples/weather.json` is a made-up one). It needs `corgi deploy`
(`src/commands/deploy.rs`: `record`, `link` and `show` keep what agents
record in `<state>/deploy/<project>/mr-<n>.json`, a file format; `tell`
types the `[deploy]` line into an agent, never into a draft). The panel lists exactly the services the merge request
touches, each for its whole life: NEEDS DEPLOY, DEPLOYING, DEPLOYED (and
the agent's verdict); none is hidden once in prod (the user's answers,
2026-12-10). Readiness alone gates Start deploy (`model.js`'s
`readiness`): on the target branch's newest commit and not reverted since
(`sources.js`'s `mainState`: the branch head, the merge base, "This
reverts commit …" in its commits since the merge), CI green (the merge
request's pipeline and the branch's at its head; the real one's master
pipelines are `skipped`, which fails nothing), approved, and the agent's
dev test passed on the head. The deploy order is the agent's advice, per
merge request: `record --step order --state recorded --order UNIT=WHY…
--manual TEXT… --commit SHA`; Ask agent for deploy order (one `[deploy]`
line, `orderPrompt`) records `asked`, which keeps the last order shown;
neither a missing nor a stale order locks anything. The workflow's
`orderHints` only go into that line (an older file's `order` rules are
read as hints) and reaches
Jenkins with the Jenkins mod's settings and client: `jenkins/api.js` and
`jenkins/util.js` are byte-for-byte copies of the Jenkins mod's, which a
test checks, so copy them again after changing those. GitLab is only read,
through the workflow's `glab` command; values go into a GraphQL query as
literals, since `glab api graphql -f 'x[]=…'` sends no list (a
`sourceBranches` filter given that way was ignored, and every merge
request came back), and a squash commit is only in REST
(`merge_requests/<iid>`). Before handing off a change to it:

```bash
herdr-app check herdr-app/mods/deploy
node herdr-app/mods/deploy/tests/test.mjs
shellcheck herdr-app/mods/deploy/install.sh
```

`check` draws the first frame alone ("No agent in focus"): after changing
a view, check a scratch copy whose `main.js` extends the view, returns a
made-up `state()` with a row in every phase, and calls each view in
`render`; a bogus builder put into one must make that check fail.

The test runs the mod against `tests/fakes.mjs`: a made-up project
`weather` (GitLab `team/weather`, merge request !41, four deploy units with
a dev and a prod job each, prod builds waiting at a plain Proceed/Abort
Release Notes input as the real ones do), served by the Jenkins mod's
`fake-jenkins.mjs` (its `seed`, `repo`, `heads`, a build's `revision` and a
job's `pauseAt`/`input` are for this) and by `tests/fake-glab.mjs`, which
answers reads from a state file, logs every call and refuses any write.
`corgi` is a stand-in in the test, so no test reaches an hc core. **Never
start, approve or reject a real Jenkins build, write to a real GitLab, or
tell a real agent**: try the mod against the fakes, in the preview window,
with a corgi wrapper that pins `HC_SESSION=preview` and the preview's
`XDG_STATE_HOME` (and unsets `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET` and
`HC_SOCKET`), named as `corgi` in the preview home's
`deploy/settings.json`; never run `corgi deploy tell` from a worker's
shell, whose environment names the user's core. A look at real data uses
`"readOnly": true` there, which disables every action.

To look at it:

```bash
node herdr-app/mods/deploy/tests/fakes.mjs <dir> 48770 &   # stop it by its pid afterwards
scripts/app-preview start
home=…                                                     # the home start printed
HERDR_APP_BIN="target/app-preview/app.noindex/Herdr Preview.app/Contents/MacOS/Herdr" herdr-app/mods/deploy/install.sh --home "$home" --panel right --layout corgi
printf '{"url":"http://127.0.0.1:48770","user":"jane","token":"fake-token"}\n' >"$home/jenkins/settings.json"
printf '{"workflows":"<dir>/workflows","corgi":"<the wrapper>"}\n' >"$home/deploy/settings.json"
```

then a fake agent on the preview's core (`hcp run --bg … --cwd <a worktree
of a repository named weather, on branch export-region>`) that reports
`state=working:app=claude-code` and logs the lines typed into it,
`do agent.focus --terminal <it>`, and `do layout.select --stack panel-body
--child deploy-panel` with `do layout.show --id panel`. States come from
the fakes: the glab state file's `mrs`, `POST /__fake/run?job=…&branch=…&sha=…`
and `/__fake/head?branch=master&sha=…` on the fake Jenkins, and `corgi deploy
record` through the wrapper. The window takes no clicks: a preview-home copy
of `main.js` whose command loop calls `this.start(s, r, cx)` (with `s =
this.state(true)` and its row `r`), `this.approve(r, r.prod.inputs[0], cx)`,
`this.askReject(…)` and `this.reject(cx)` does them.

Found in the preview (2026-12-10):

- The app's `readTextFile` answers null, as for a missing file, for a path
  outside the home folder (a preview home under `/tmp`); `sources.js`'s
  `readFile` then reads it with `cat`.
- A fake agent that reads its input in the tty's canonical mode never sees
  a `[deploy]` line end: macOS caps a canonical line at 1024 bytes, and the
  line is longer. Read raw, as Claude Code does (Python's `tty.setraw`,
  Enter is `\r`), to log each line typed in.
- Herdr 0.1.21's `main` shows the `sheet-tabs` tab bar, which the Jenkins
  and Jira installers cannot put a button into (they say so and leave
  it); the Deploy installer clones it (above). Its test runs a stand-in of
  it; after a Herdr update, install into a scratch home holding copies of
  the real `mods/sheet-tabs` and `mods/tabs`, `installed.json` and `main`
  as a personal layout, with the real `herdr-app check`. `scripts/app-preview
  start` left the preview on `main`: clone it to `corgi` (`do layout.clone
  --name main --as corgi`) before installing with `--layout corgi`.
- The real Jenkins took over a minute for 40 builds with their git data;
  the panel reads 12 per dev job, and a job not read yet shows "reading",
  never NOT ON DEV.
- After a reload of the mod (an install), the tab bar may hide the panel
  again: `layout.select` and `layout.show` before a shot.

### After a merge

After changes are merged into the primary checkout, one command, run in that
checkout, makes them live. On Corgi's merge line, the Corgi project's
supervisor runs it there itself and then tells the user which build now
runs (`corgi --version`); the user can still run it by hand:

```bash
CORGI_BUILD=source herdr-app/install.sh
```

It builds `target/release/corgi` from what is checked out, installs the
daemon's service again, which restarts the daemon on the new binary, puts
the mod into the app's home when it differs, and makes sure the layout
has the Projects list (which, once it has, changes nothing). Nothing else
needs reloading: the app reloads a mod the moment its files change (each
shown copy starts over, so an open "Open project" field or a merge's result
is gone) and a layout the moment its file changes, so the window needs no
`layout.switch` again (seen in the preview window: an install's swap of
the mod's folder reloads it); a mod that failed to load keeps its old build
running and shows in `herdr-app status`. The mods and the daemon run that
checkout's `target/release/corgi`; `corgi` on `PATH`, which supervisors and
workers run, is the same binary only while `~/.local/bin/corgi` links it,
and the install says when it links another. A worker never runs this: it
writes into the user's app home and restarts their daemon.

The Projects list says when it is due: its last line names the build that
answers (`Corgi 0.2.3 · 5b50895`, from `corgi --version`, which `build.rs`
gives the commit), adds `· main is newer` with this command once the
checkout the binary was built in has commits the build lacks, and warns
when the daemon is not running or still runs another build (`corgi daemon
install` starts it again).

`build.rs` runs again when the checkout's `HEAD` or a file that goes into
the binary changes (its `INPUTS`: `src`, `supervisor`, the manifests), so
every commit rebuilds the crate once, and a build
with uncommitted changes to those says `modified`. A new directory whose
files are compiled into the binary must be added to `INPUTS`, or a change
there keeps the old commit and no `modified`.

## Testing on hc (herdr-core)

`src/hc/tests.rs` drives the hc client against a fake
`hc` script (canned output per command, or per call with `CMD.N.out`), and
`tests/open.rs` the real binary's `corgi open`, `projects`, `supervisor
--terminal`, `app-layout` and `close` against another (`CORGI_HC_BIN`), with a
private home and state. A command that asks `hc` only while its core runs
(`HcSeen::look` in `src/commands/status.rs`: `corgi merge`, `corgi close`) sees
a running core in a test when `HC_SOCKET` names a `UnixListener` the test
holds, at a short `/tmp` path (the socket path limit). A supervisor start prepares its state directory,
so a core test that starts one goes through `start_supervisor_with` and
`supervisor::prepare_at` with a scratch base, never the real one. A test
project inside this checkout (under `target/`) is Corgi's own repository to
`git rev-parse`, so `tests/open.rs` keeps its projects in a `ScratchDir`.
A worktree launch (`Checkout::Worktree`) in a test would make a real
checkout under `~/.herdr/worktrees`: use `create_worktree_in`. To
try the commands live, use the user's core, which must never be stopped or
restarted, and only terminals you start; remove each by address
(`hc kill t7; hc rm t7`), never by name pattern. Things that bit:

- hc wraps what one agent's terminal sends to a program that has reported
  a status: `hc send t7 /exit` run from a worker's terminal (yours) arrives
  as `<hc from="t2p w-name">/exit</hc>`, a message, not the command, and a
  shell line arrives unrunnable. `HcClient::send` removes `HC_TERMINAL_ID`
  for that reason; by hand, `env -u HC_TERMINAL_ID hc send …`. A first send
  to a shell that never reported is not wrapped, so the wrapping shows only
  on the second start in the same terminal.
- `hc ls --json` gives `status` as a bare word and no labels; `hc get` gives
  a record and the labels. hc's options after the program are the
  program's (`hc run … sleep 60 --json` passes `--json` to `sleep`), so put
  `--json` before `--`.
- A worker's shell is itself an hc terminal (`HC_TERMINAL_ID`), so a
  command you run there acts as from inside hc. To act as a plain terminal
  outside it, run with `env -u HC_TERMINAL_ID -u HC_TERMINAL_SOCKET`; to
  act inside another terminal, run the command as
  `hc run --name <probe> --cwd <dir> -- <corgi> …` and `hc rm` it after.
- A Claude Code started under hc answers in the user's own permission
  mode (auto mode here) and may draft a `/feedback` report about what it
  saw; such a draft goes away with its terminal, and is never sent unless
  someone presses its key.
- `--model haiku` keeps a test cheap. A scratch project's folder-trust
  question is answered by Corgi when `CORGI_CREATED_PROJECTS_FILE` names a
  file listing the project's real path (`/private/tmp/…` on macOS).
- Afterwards remove the worktree with `git worktree remove`, and the
  state directory under `~/.local/state/corgi/supervisors/<project>`, the
  transcripts under `~/.claude/projects/`, OpenCode's sessions
  (`opencode session delete`, run in the project) and the lock under
  `~/.local/state/corgi/hc/` that the test created.

### Testing `corgi daemon`

`src/waker/hc/tests.rs` drives the daemon's passes
against a fake core (`waker::hc::Core`); `hc/daemon/tests.rs` covers its
resume and space decisions, its lock, the event stream (a fake socket) and
`hc/tests.rs` the watch-only viewer (a fake `hc` that paints in a
pseudo-terminal) and the real paints in `fixtures/input_box/hc-observe-*`.
`scripts/test-install` covers `herdr-app/install.sh`'s daemon and OpenCode
parts with a fake release binary that logs its calls. What a daemon says of
itself (its lock, `corgi daemon status`, the `daemon` of `corgi status
--json`) needs no core: `corgi daemon` run with `env -i`, a private `HOME`
and `XDG_STATE_HOME`, `HC_SOCKET` naming a socket that does not exist and
`CORGI_HC_BIN` a script that logs its calls takes its lock and waits,
asking hc nothing; run the other commands in the same environment, and stop
it by its pid (start it as `env -i … corgi daemon &`, not through a shell
function, or `$!` is a subshell's). A live test of the
daemon's passes stops and starts a core, so it never uses the user's:

- Run a core of your own with a short state path (`HC_SESSION=x`,
  `XDG_STATE_HOME=~/.cdt/s`: the socket path limit is 103 bytes) and an
  `env -i` environment: `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, a `PATH`
  with `~/.local/bin`, and the `SSH_CONNECTION`/`SSH_CLIENT` of an SSH
  session. Without those, `hc server start` starts the core through a
  launchd job, and every Claude Code in it says `Login expired`. The same
  `XDG_STATE_HOME` keeps Corgi's state (supervisors, inboxes, the daemon's
  log) out of the real one, and hc passes it, with `HC_SESSION`, to every
  terminal. Run every `hc` and `corgi` call of the test through that
  environment (a wrapper script), or it reaches the user's core.
- List the scratch project in `$XDG_STATE_HOME/corgi/created-projects` so
  Corgi answers its folder-trust question.
- Run `corgi daemon` in the background with that environment and stop it by
  its pid; `CORGI_DEBUG_HANDOVER_PERCENT=1` and
  `CORGI_DEBUG_HANDOVER_IDLE_SECS=30` force a handover in a minute or two,
  and hand every new session over again a minute later, so restart the
  daemon without them right after. A test LaunchAgent gets a label of its
  own (`corgi daemon install --label io.github.zyrre.corgi-daemon-test`
  in that environment) and `corgi daemon uninstall --label …` before you
  finish; never run the plain `corgi daemon install` for the user.
- `hc keys` types a draft into a supervisor's box (it does not count as a
  person typing for hc's send, but the box holds it), and `backspace` keys
  clear it.
- `hc attach --observe` waits half a second for answers to its questions
  before it paints; a read that stops at the first quiet moment gets no
  screen.
- Afterwards, besides the above: `hc kill` and `hc rm` each terminal by
  address, `hc server stop` the core, delete its state folder, the worktrees
  under `~/.herdr/worktrees/<project>`, and the transcripts of the project
  and of each worktree under `~/.claude/projects/`.

## Releasing

No release is cut until the user asks for one (decision 2026-11-09).

Bump `version` in `Cargo.toml` (and run `cargo build` so `Cargo.lock`
follows), commit, and push a `vX.Y.Z` tag matching it. The piped install
(`--version X.Y.Z`) runs that tag's `herdr-app/install.sh`, so the tag
must hold the installer. `.github/workflows/release.yml` then builds the
four binaries and publishes the GitHub release with them and their
`SHA256SUMS`; it refuses a tag that does not match `Cargo.toml`.

After the artifacts exist, independently download all four binaries and hash
those bytes; compare with the published `SHA256SUMS`, GitHub asset digests and
retained CI/publication evidence. Review and commit `checksums/vX.Y.Z.sha256`
in a follow-up source change. Each line is exactly `vX.Y.Z <lowercase 64-digit
SHA256> <asset filename>` with no header, comments, blank lines or duplicates;
the version in every row must match the filename and `Cargo.toml`.
Use the four exact platform asset names from the release workflow. Never
replace existing pins just because mutable release assets changed: investigate
the discrepancy. Keep verification evidence with the review. Until reviewed
pins reach the source checkout users install, that version builds from source.
The release tag need not contain its own future binary hashes, and the release
workflow must not automatically grant trust to its output by committing pins.
