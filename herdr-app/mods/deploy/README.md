# Deploy

A panel for the Herdr app that shows, for the agent session in focus, the
whole road from its merge request to a verified prod deploy, and lets you
start each prod deploy from it.

- **The line on top** says where the merge request stands and whether
  something waits for you ("api waits for your approval", in yellow with
  YOUR TURN), on its state's color.
- **The road**: four dots, MR, Dev, Prod and Verified, each done (green
  check), under way (spinner), waiting for you (yellow hand, breathing),
  failed (red cross) or not yet (an empty ring).
- **Merge request**: its title (a click opens it), branch, head commit and
  author; OPEN, DRAFT, MERGED or CLOSED; APPROVED and by whom, or NOT
  APPROVED; its pipeline.
- **Dev**: for each service the change touches, whether dev runs the merge
  request's head (CURRENT), an older commit of its branch (OLDER), another
  branch deployed since (REPLACED), a dev build of it running or failed, or
  NOT ON DEV; then the dev test as the agent recorded it, with its one or
  two lines, and STALE when it tested another commit than the head.
- **Prod**: each service to redeploy, each with its own controls, in the
  deploy order the session's agent investigated for this merge request.
  Until it has recorded one, the services are listed by name under ORDER
  NOT INVESTIGATED, every Start deploy is locked (a lock on the button,
  "needs the deploy order" beside it), and **Ask agent for deploy order**
  types one `[deploy]` line asking the agent to work it out: dependencies
  between the services, migrations, config, other merge requests and prod
  deploys that could interfere, and steps a person must take. Once it is
  recorded the services are numbered in the agent's order with its reason
  for each, under "Order by the agent", when and at which commit it was
  investigated, its one or two lines and its manual steps; STALE (with Ask
  again) once the merge request moved since. A service the change touches
  that the order leaves out is listed last, NOT IN ORDER, and stays locked.
  **Start deploy** (once the merge request is merged and ordered; the next
  one to deploy breathes) builds its prod Jenkins job and tells the
  session's agent. The build's stages then show as a segmented bar
  and a list; at the input step the row turns yellow with **Approve** and
  **Reject…** (Reject asks first, as Jenkins' Abort). Then TO PROD while it
  rolls out, VERIFYING until the agent's verdict, and VERIFIED, NO
  REGRESSIONS (the change not confirmed) or REGRESSIONS, with the agent's
  lines. A service prod already runs the change on shows IN PROD.

It changes nothing else: it never merges, deploys to dev, rolls back, or
writes to GitLab, which it only reads.

## What it needs

- **Corgi**'s `corgi` command (`corgi deploy`), which keeps what the agents
  record and types the `[deploy]` line into an agent. The panel finds it as
  the Corgi mod does, or by `corgi` in `deploy/settings.json`.
- **The Jenkins mod's settings**: the panel reaches Jenkins with the URL,
  user and API token saved in the Jenkins panel (`jenkins/settings.json` in
  the app's home). The token's Jenkins user must be allowed to build the
  prod jobs and answer their input step.
- **glab**, signed in to your GitLab, and **git**.
- **A workflow file** for each project, below.

## Install

```bash
herdr-app/mods/deploy/install.sh --panel right
```

puts the mod into the app's home and the panel into the layout's right-hand
panel, beside Files and Changes, with a Deploy button in the tab bar (as the
Jenkins and Jira mods' installers do: `--layout NAME`, `--panel off`,
`--uninstall`, `--home DIR`; `--help` says more). Without `--panel` it
changes no layout: `herdr-app do tab.new --name Deploy --mod deploy` shows it
in a tab.

## The workflow file

Everything about a project is in `~/.config/corgi/deploy/<project>.json`,
where `<project>` is the name of the folder of the repository's primary
checkout (`weather` for every worktree of it). Without one, the
panel says so and where to put it. `examples/weather.json` is a whole one,
for a made-up project:

| Field | What it is |
| --- | --- |
| `gitlab.host` | GitLab's host, for `glab api --hostname` |
| `gitlab.project` | the project's path, `team/weather` |
| `gitlab.glab` | how to run glab, as a command and its first arguments (default `["glab"]`); for a token kept in a file your shell reads: `["/bin/zsh", "-c", ". ~/.gitlab-token.sh; exec glab \"$@\"", "glab"]` |
| `jenkins.repo` | how a build's git data names the project's repository (a remote URL ends with it); default `gitlab.project` |
| `jenkins.dev.folder` | the folder of the dev jobs |
| `jenkins.dev.branchParameter` | the dev jobs' parameter naming the branch they build (default `gitBranch`) |
| `jenkins.prod.folder` | the folder of the prod jobs, which build the target branch with no parameters |
| `jenkins.prod.input` | the stage that waits at an input step for your approval |
| `jenkins.prod.deployStage` | the stage that rolls out to prod (default: a stage whose name says prod) |
| `jenkins.prod.stages` | the prod jobs' stages, to show the ones still to come |
| `services.affected` | the command that says which services a change touches (below) |
| `services.job` | a service's job, `{service}` its name (default `{service}`) |
| `services.units` | a service deployed by several jobs, each a unit of its own: `{ "alarm": { "alarm-notify": "alarm-notify_master", … } }` |
| `orderHints` | what the agent should know when it investigates a merge request's deploy order (strings, given in the line that asks it); the order itself is the agent's, per merge request |
| `watch.during` | what the agent watches while the deploy runs (`{service}`, `{unit}`, `{job}`, `{build}`, `{mr}`, `{branch}` are filled in) |
| `watch.after` | what it checks once the deploy is done |
| `prompt` | anything else the `[deploy]` line should say |

### Which services need a redeploy

`services.affected` is a command of yours, run in the session's checkout
with the paths the merge request changes on its input, one a line (also in
`$DEPLOY_CHANGED`, with `$DEPLOY_MR` and `$DEPLOY_HEAD`). It prints a
service (or unit) a line, with what made it one after a tab. For a Go
monorepo whose binaries are `cmd/<service>`, a service needs a redeploy
when its binary holds a changed file: a file of a package its main package
imports at any depth (`go list -deps`), its own manifests, or what every
build depends on (`go.mod`); `examples/weather-affected.sh` does that.

Of those, the panel shows a service as IN PROD, with nothing to start, when
the commit prod's last good build ran holds the change (GitLab's merge base
of the two is the change's commit: the merge commit, the squash commit, or
the head of a fast-forward merge). Before the merge, nothing in prod holds
it.

## What the agents do

When you press Start deploy, the panel types one line into the session's
agent, starting `[deploy]`: which merge request, service and Jenkins build;
to start the watchers `watch.during` names now, to follow the build, and
once it is done to check for regressions and errors (`watch.after`) and to
confirm the change works if it can; and how to record each step. It types
nothing into a box that holds a draft: the panel then says the agent was
not told, with **Tell again**.

What an agent records shows in the panel within seconds. Paste this into
your agents' instructions (CLAUDE.md, AGENTS.md), with your project's
folder:

```text
The Herdr app's Deploy panel shows your merge request's way to prod. Record
there, with one or two short lines each:
- after testing your change on dev:
  corgi deploy record --mr <n> --step dev-test --state testing|passed|failed --commit <sha> --summary "<what you tested and found>"
- if your merge request's branch is not your checkout's branch:
  corgi deploy link --mr <n>
- when a [deploy] line asks for your merge request's deploy order, after
  investigating dependencies, migrations, config and interfering merge
  requests or deploys (every service to deploy, first to last):
  corgi deploy record --mr <n> --step order --state recorded --commit <head sha> --order <service>=<why> --order <service>=<why> --manual "<a step a person takes, and when>" --summary "<1-2 lines>"
- when a [deploy] line tells you a prod deploy started, as it says:
  corgi deploy record --mr <n> --service <unit> --step watch --state watching|stopped --summary "<what you watch>"
  corgi deploy record --mr <n> --service <unit> --step verify --state verifying|ok|unconfirmed|regressions --summary "<what you checked and found>"
Run them in your checkout, or pass --project <its folder>.
```

`ok` means no regressions and the change seen working; `unconfirmed` no
regressions, but the change could not be seen. `corgi deploy --help` has
the rest. The records are files in Corgi's state folder,
`deploy/<project>/mr-<n>.json`.

The panel finds a session's merge request by the merge request its folder
was tied to (`corgi deploy link`, or any `record` run there), else by its
branch (the branch it tracks, then its own name), else by a merge request
holding its head commit.

## Settings

`deploy/settings.json` in the app's home, all optional:

```json
{ "workflows": "~/.config/corgi/deploy", "corgi": "/path/to/corgi", "readOnly": false }
```

`readOnly: true` shows everything and starts and answers nothing.

## Limits of this first version

- Start deploy takes the prod job's next build number as its build; a
  build someone else starts at the same moment can take it.
- An input step that asks for values is answered in Jenkins (Approve opens
  its page); one that asks nothing, as Proceed or Abort, is answered here.
- The panel follows the focused agent on this computer.
