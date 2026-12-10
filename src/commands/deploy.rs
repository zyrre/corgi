//! `corgi deploy`: what an agent found while its merge request goes to dev
//! and to prod, kept for the Herdr app's Deploy panel
//! (`herdr-app/mods/deploy`), and the panel's way of telling an agent that a
//! prod deploy started.
//!
//! One file per project and merge request,
//! `<state>/deploy/<project>/mr-<n>.json`, holds the steps recorded for it:
//! the dev test, and per service the deploy the panel started, the
//! watchers the agent runs and its verdict once the deploy is done. Agents
//! write it with `corgi deploy record` (and `link`, which ties their folder
//! to the merge request when its branch is not theirs); the panel reads it
//! with `corgi deploy show`. A writer takes the file's lock, so the panel
//! and an agent never lose each other's step.

use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::{
    draft,
    git::{git_output, trust_root},
    harness::Harness,
    hc::{HARNESS_LABEL, HcClient, Terminal},
    paths::{corgi_state_dir, dir_name, expand_home},
    time::unix_now,
};

pub const DEPLOY_USAGE: &str = "\
Usage: corgi deploy record [--project DIR|NAME] --mr N --step STEP --state STATE
                           [--service NAME] [--summary TEXT] [--commit SHA] [--build N]
                           [--order UNIT=WHY]... [--manual TEXT]...
       corgi deploy link [--project DIR|NAME] --mr N
       corgi deploy show [--project DIR|NAME] (--mr N | --folder DIR) --json
       corgi deploy tell --terminal ADDRESS --text TEXT --json

Keeps what an agent found while its merge request goes to dev and to prod,
for the Herdr app's Deploy panel, which shows it beside the merge request,
the dev deploy and each service's prod deploy.

record   Records one step of merge request N (its iid, as in !N):
           --step order     the deploy order the agent investigated (no
                            --service): --state recorded with an --order
                            UNIT=WHY for each service to deploy, first to
                            last, and its reason; --manual for each step a
                            person must take, and when (\"before api: set
                            X in its config\"); --commit the merge
                            request's head it was investigated at. The
                            panel records asked when it asks the agent;
                            investigating while the agent works on it
                            keeps the last order
           --step dev-test  the change tested on dev (no --service);
                            --state testing, passed or failed, and --commit
                            the commit tested (dev must run it)
           --step watch     the watchers of --service: watching or stopped
           --step verify    the check of --service once its prod deploy is
                            done: verifying, ok (no regressions, and the
                            intended change seen working), unconfirmed (no
                            regressions, but the change could not be seen)
                            or regressions
           --step deploy    the prod deploy of --service the panel started:
                            started or told, with --build (the panel's own)
         --summary is the result in one or two short lines, as the panel
         shows it. A later record of the same step replaces the earlier.
link     Ties the folder it is run in (an agent's worktree) to merge request
         N, for when the merge request's branch is not the folder's.
         record does the same.
show     Prints merge request N's record as JSON (--folder: the merge
         request the folder was last tied to), or {\"mr\": null}.
tell     Types TEXT into the agent at ADDRESS (an hc terminal whose program
         reports a status) and presses Enter, unless its input box holds a
         draft someone is writing. Used by the Deploy panel's Start deploy.

--project is the project's folder (any checkout of it, a worktree too) or
its name, the name of its primary checkout's folder; by default the
current directory's. The records are under the state directory
($XDG_STATE_HOME/corgi, else ~/.local/state/corgi), in deploy/<project>/.";

/// The version of the record's shape: fields may be added under it.
const RECORD_VERSION: u32 = 1;

/// The longest summary kept, in characters: two short lines.
const SUMMARY_MAX: usize = 400;

/// The steps an agent or the panel records, and the states each may be in.
const STEPS: &[(&str, &[&str])] = &[
    ("order", &["asked", "investigating", "recorded"]),
    ("dev-test", &["testing", "passed", "failed"]),
    ("deploy", &["started", "told"]),
    ("watch", &["watching", "stopped"]),
    ("verify", &["verifying", "ok", "unconfirmed", "regressions"]),
];

/// One step as recorded: its state, what it came to, and when.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Step {
    pub state: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<u64>,
    /// The order step's services, first to last, each with its reason.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub units: Vec<Placed>,
    /// The order step's steps a person must take, each saying when.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manual: Vec<String>,
    /// Unix seconds.
    pub at: u64,
}

/// One service in a recorded deploy order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Placed {
    pub unit: String,
    #[serde(default)]
    pub why: String,
}

/// `UNIT=WHY` as `--order` gives it; the reason may be left out.
fn placed(text: &str) -> Result<Placed> {
    let (unit, why) = text.split_once('=').unwrap_or((text, ""));
    let unit = unit.trim();
    anyhow::ensure!(
        !unit.is_empty() && !unit.contains(char::is_whitespace),
        "--order takes UNIT=WHY, a service's name and its reason, not {text:?}"
    );
    Ok(Placed {
        unit: unit.to_string(),
        why: summary_of(why),
    })
}

/// What is recorded for one merge request of a project. A file format:
/// the fields' names are read by the Deploy panel.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub mr: u64,
    /// The folders tied to it, each with when it was last.
    #[serde(default)]
    pub folders: BTreeMap<String, u64>,
    /// The deploy order the agent investigated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<Step>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_test: Option<Step>,
    /// Per service (a deploy unit, as the project's workflow names it), its
    /// steps by name: `deploy`, `watch`, `verify`.
    #[serde(default)]
    pub services: BTreeMap<String, BTreeMap<String, Step>>,
}

pub fn deploy_command(args: &[String]) -> Result<()> {
    let rest = args.get(1..).unwrap_or_default();
    match args.first().map(String::as_str) {
        Some("record") => record_command(rest, false),
        Some("link") => record_command(rest, true),
        Some("show") => show_command(rest),
        Some("tell") => tell_command(rest),
        Some(other) => bail!("unknown deploy command {other:?}\n\n{DEPLOY_USAGE}"),
        None => bail!("corgi deploy needs a command\n\n{DEPLOY_USAGE}"),
    }
}

/// The options every command reads, each once.
#[derive(Debug, Default)]
struct Options {
    project: Option<String>,
    mr: Option<u64>,
    step: Option<String>,
    state: Option<String>,
    service: Option<String>,
    summary: Option<String>,
    commit: Option<String>,
    build: Option<u64>,
    folder: Option<String>,
    terminal: Option<String>,
    text: Option<String>,
    order: Vec<String>,
    manual: Vec<String>,
    json: bool,
}

fn parse(args: &[String]) -> Result<Options> {
    let mut options = Options::default();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let mut value = |name: &str| {
            args.next()
                .cloned()
                .with_context(|| format!("{name} needs a value\n\n{DEPLOY_USAGE}"))
        };
        let number = |name: &str, text: String| {
            text.trim()
                .trim_start_matches(['!', '#'])
                .parse::<u64>()
                .with_context(|| format!("{name} takes a number, not {text:?}"))
        };
        match arg.as_str() {
            "--project" => options.project = Some(value(arg)?),
            "--mr" => options.mr = Some(number(arg, value(arg)?)?),
            "--step" => options.step = Some(value(arg)?),
            "--state" => options.state = Some(value(arg)?),
            "--service" => options.service = Some(value(arg)?),
            "--summary" => options.summary = Some(value(arg)?),
            "--commit" => options.commit = Some(value(arg)?),
            "--build" => options.build = Some(number(arg, value(arg)?)?),
            "--folder" => options.folder = Some(value(arg)?),
            "--terminal" => options.terminal = Some(value(arg)?),
            "--text" => options.text = Some(value(arg)?),
            "--order" => options.order.push(value(arg)?),
            "--manual" => options.manual.push(value(arg)?),
            "--json" => options.json = true,
            other => bail!("unknown option {other:?}\n\n{DEPLOY_USAGE}"),
        }
    }
    Ok(options)
}

/// The project's name and, when it was given as a folder (or is the current
/// directory), the top of that checkout, which a record ties to the merge
/// request.
fn project_of(given: Option<&str>) -> Result<(String, Option<PathBuf>)> {
    let dir = match given {
        Some(text) => {
            let path = PathBuf::from(expand_home(text.trim()));
            if !path.is_dir() {
                anyhow::ensure!(
                    !text.contains('/') && !text.trim().is_empty() && !text.starts_with('.'),
                    "--project {text:?} is neither a folder nor a project's name"
                );
                return Ok((text.trim().to_string(), None));
            }
            path
        }
        None => env::current_dir().context("read the current directory")?,
    };
    let dir = std::path::absolute(&dir).unwrap_or(dir);
    let root = trust_root(&dir);
    let name = dir_name(&root)
        .with_context(|| format!("{} has no folder name", root.display()))?
        .to_string();
    let top = git_output(&dir, &["rev-parse", "--show-toplevel"])
        .ok()
        .map(|top| PathBuf::from(top.trim()))
        .filter(|top| !top.as_os_str().is_empty());
    Ok((name, top))
}

/// The folder of a project's records.
fn project_dir(base: &Path, project: &str) -> PathBuf {
    base.join("deploy").join(project)
}

fn record_path(base: &Path, project: &str, mr: u64) -> PathBuf {
    project_dir(base, project).join(format!("mr-{mr}.json"))
}

fn state_base() -> Result<PathBuf> {
    corgi_state_dir().context("no state directory: set HOME or XDG_STATE_HOME")
}

/// The record of `mr`, or an empty one.
pub fn read_record(base: &Path, project: &str, mr: u64) -> Result<Record> {
    let path = record_path(base, project, mr);
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).with_context(|| format!("read {}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Record {
            version: RECORD_VERSION,
            project: project.to_string(),
            mr,
            ..Record::default()
        }),
        Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
    }
}

/// Changes the record of `mr` under its lock and writes it whole, so a
/// writer beside it (the panel, another agent) loses nothing.
pub fn update_record(
    base: &Path,
    project: &str,
    mr: u64,
    change: impl FnOnce(&mut Record) -> Result<()>,
) -> Result<Record> {
    let dir = project_dir(base, project);
    fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
    let lock_path = dir.join(format!("mr-{mr}.lock"));
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .with_context(|| format!("open {}", lock_path.display()))?;
    lock.lock()
        .with_context(|| format!("lock {}", lock_path.display()))?;
    let mut record = read_record(base, project, mr)?;
    record.version = RECORD_VERSION;
    record.project = project.to_string();
    record.mr = mr;
    change(&mut record)?;
    let path = record_path(base, project, mr);
    let temporary = dir.join(format!(".mr-{mr}.json.{}", std::process::id()));
    let text = format!("{}\n", serde_json::to_string_pretty(&record)?);
    fs::write(&temporary, text)
        .and_then(|()| fs::rename(&temporary, &path))
        .with_context(|| format!("write {}", path.display()))?;
    Ok(record)
}

/// A summary as the panel shows it: its first two lines, trimmed, cut to
/// [`SUMMARY_MAX`] characters.
fn summary_of(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(2)
        .collect();
    let joined = lines.join("\n");
    if joined.chars().count() <= SUMMARY_MAX {
        return joined;
    }
    let mut cut: String = joined.chars().take(SUMMARY_MAX - 1).collect();
    cut.push('…');
    cut
}

/// Checks a step and its state against [`STEPS`], and that a service is
/// named exactly when the step is a service's.
fn check_step(step: &str, state: &str, service: Option<&str>) -> Result<()> {
    let Some((_, states)) = STEPS.iter().find(|(name, _)| *name == step) else {
        let names: Vec<&str> = STEPS.iter().map(|(name, _)| *name).collect();
        bail!(
            "--step takes {}, not {step:?}\n\n{DEPLOY_USAGE}",
            names.join(", ")
        );
    };
    anyhow::ensure!(
        states.contains(&state),
        "--state of --step {step} takes {}, not {state:?}",
        states.join(", ")
    );
    if step == "dev-test" || step == "order" {
        anyhow::ensure!(
            service.is_none(),
            "--step {step} is the merge request's, with no --service"
        );
    } else {
        anyhow::ensure!(
            service.is_some_and(|s| !s.trim().is_empty()),
            "--step {step} needs --service, the service it is for"
        );
    }
    Ok(())
}

fn record_command(args: &[String], link_only: bool) -> Result<()> {
    let options = parse(args)?;
    let mr = options
        .mr
        .with_context(|| format!("--mr is needed: the merge request's number\n\n{DEPLOY_USAGE}"))?;
    let (project, top) = project_of(options.project.as_deref())?;
    let step = if link_only {
        anyhow::ensure!(
            options.step.is_none() && options.state.is_none(),
            "corgi deploy link takes no --step: use corgi deploy record"
        );
        None
    } else {
        let step = options
            .step
            .clone()
            .with_context(|| format!("--step is needed\n\n{DEPLOY_USAGE}"))?;
        let state = options
            .state
            .clone()
            .with_context(|| format!("--state is needed\n\n{DEPLOY_USAGE}"))?;
        check_step(&step, &state, options.service.as_deref())?;
        anyhow::ensure!(
            step == "order" || (options.order.is_empty() && options.manual.is_empty()),
            "--order and --manual go with --step order"
        );
        anyhow::ensure!(
            step != "order" || state != "recorded" || !options.order.is_empty(),
            "--step order --state recorded needs an --order UNIT=WHY for each service, first to last"
        );
        Some((step, state))
    };
    // The folder a person or an agent records from is tied to the merge
    // request; a folder given by --folder (the panel's) is too.
    let folder = options
        .folder
        .as_deref()
        .map(|f| PathBuf::from(expand_home(f)))
        .or(top);
    let now = unix_now();
    let record = update_record(&state_base()?, &project, mr, |record| {
        if let Some(folder) = &folder {
            record
                .folders
                .insert(folder.to_string_lossy().into_owned(), now);
        }
        if let Some((step, state)) = step {
            let entry = Step {
                state,
                summary: summary_of(options.summary.as_deref().unwrap_or("")),
                commit: options.commit.clone().filter(|c| !c.trim().is_empty()),
                build: options.build,
                units: options
                    .order
                    .iter()
                    .map(|text| placed(text))
                    .collect::<Result<_>>()?,
                manual: options.manual.iter().map(|m| summary_of(m)).collect(),
                at: now,
            };
            if step == "order" {
                put_order(record, entry);
                return Ok(());
            }
            match options.service.as_deref() {
                None => record.dev_test = Some(entry),
                Some(service) => {
                    record
                        .services
                        .entry(service.trim().to_string())
                        .or_default()
                        .insert(step, entry);
                }
            }
        }
        Ok(())
    })?;
    if options.json {
        println!("{}", serde_json::to_string(&record)?);
    } else {
        println!(
            "Recorded for {project} !{mr}: {}",
            record_path(&state_base()?, &project, mr).display()
        );
    }
    Ok(())
}

/// Records the order step: a recorded order replaces the last; asked again
/// or under way, the last order stays shown, with the commit it was
/// investigated at, until the next is recorded.
fn put_order(record: &mut Record, mut entry: Step) {
    if entry.state != "recorded"
        && let Some(last) = record.order.as_ref().filter(|l| !l.units.is_empty())
    {
        entry.units = last.units.clone();
        entry.manual = last.manual.clone();
        entry.commit = last.commit.clone();
    }
    record.order = Some(entry);
}

/// The merge request `folder` was last tied to, of those recorded for
/// `project`.
pub fn linked_mr(base: &Path, project: &str, folder: &str) -> Option<u64> {
    let entries = fs::read_dir(project_dir(base, project)).ok()?;
    entries
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let name = path.file_name()?.to_str()?;
            let mr: u64 = name
                .strip_prefix("mr-")?
                .strip_suffix(".json")?
                .parse()
                .ok()?;
            let record: Record = serde_json::from_str(&fs::read_to_string(&path).ok()?).ok()?;
            let at = *record.folders.get(folder)?;
            Some((at, mr))
        })
        .max()
        .map(|(_, mr)| mr)
}

fn show_command(args: &[String]) -> Result<()> {
    let options = parse(args)?;
    anyhow::ensure!(
        options.json,
        "corgi deploy show prints JSON only for now: pass --json"
    );
    let (project, _) = project_of(options.project.as_deref())?;
    let base = state_base()?;
    let mr = match (options.mr, options.folder.as_deref()) {
        (Some(mr), _) => Some(mr),
        (None, Some(folder)) => linked_mr(&base, &project, &expand_home(folder)),
        (None, None) => bail!("corgi deploy show needs --mr or --folder\n\n{DEPLOY_USAGE}"),
    };
    let Some(mr) = mr else {
        println!("{}", serde_json::json!({ "project": project, "mr": null }));
        return Ok(());
    };
    let path = record_path(&base, &project, mr);
    let record = read_record(&base, &project, mr)?;
    let mut value = serde_json::to_value(&record)?;
    value["recorded"] = path.exists().into();
    println!("{value}");
    Ok(())
}

/// What a tell asks of hc, so its tests need no core.
pub trait TellCore {
    fn find(&self, address: &str) -> Result<Option<Terminal>>;
    /// Whether the terminal's input box holds text; `None` when it cannot
    /// be told.
    fn holds_draft(&self, terminal: &Terminal, harness: &Harness) -> Option<bool>;
    fn send(&self, address: &str, text: &str) -> Result<()>;
}

impl TellCore for HcClient {
    fn find(&self, address: &str) -> Result<Option<Terminal>> {
        HcClient::find(self, address)
    }

    fn holds_draft(&self, terminal: &Terminal, harness: &Harness) -> Option<bool> {
        let paint = self
            .observe_paint(&terminal.address, terminal.cols, terminal.rows)
            .ok()?;
        draft::holds_draft(harness, &paint)
    }

    fn send(&self, address: &str, text: &str) -> Result<()> {
        HcClient::send(self, address, text).map(drop)
    }
}

/// The harness of an agent's terminal: Corgi's label for one it started,
/// else what the agent reports itself as (`claude-code`, `codex`).
fn harness_of(terminal: &Terminal) -> Harness {
    if let Some(kind) = terminal.label(HARNESS_LABEL) {
        return Harness::from_kind(kind);
    }
    match terminal.status.as_ref().map(|s| s.app.as_str()) {
        Some("claude-code" | "claude") => Harness::Claude,
        Some(app) => Harness::from_kind(app),
        None => Harness::from_kind(""),
    }
}

/// What a tell came to: sent, with a note when the box could not be read.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Told {
    pub sent: bool,
    pub terminal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Types `text` into the agent at `address`, as the daemon types a wake:
/// never into a draft, and only into a live terminal whose program reports
/// a status (an agent, not a shell).
pub fn tell(core: &dyn TellCore, address: &str, text: &str) -> Result<Told> {
    let text = text.trim();
    anyhow::ensure!(!text.is_empty(), "--text is empty: nothing to tell");
    let terminal = core
        .find(address)?
        .filter(Terminal::is_live)
        .with_context(|| format!("no live terminal {address}: the agent has gone"))?;
    anyhow::ensure!(
        terminal.status.is_some(),
        "{address} runs no agent (its program reports no status): nothing was typed"
    );
    let harness = harness_of(&terminal);
    let note = match core.holds_draft(&terminal, &harness) {
        Some(true) => bail!(
            "{address}'s input box holds a draft someone is writing: nothing was typed. \
             Send or clear the draft, then tell it again"
        ),
        Some(false) => None,
        None => Some(format!(
            "Found no input box on {address}'s screen; typed anyway"
        )),
    };
    core.send(address, text)?;
    Ok(Told {
        sent: true,
        terminal: address.to_string(),
        note,
    })
}

fn tell_command(args: &[String]) -> Result<()> {
    let options = parse(args)?;
    let address = options
        .terminal
        .as_deref()
        .with_context(|| format!("--terminal is needed\n\n{DEPLOY_USAGE}"))?;
    let text = options
        .text
        .as_deref()
        .with_context(|| format!("--text is needed\n\n{DEPLOY_USAGE}"))?;
    let client = HcClient::from_env()?;
    let told = tell(&client, address, text)?;
    if options.json {
        println!("{}", serde_json::to_string(&told)?);
    } else {
        println!("Told {address}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::{
        hc::Status,
        test_support::{ScratchDir, git, git_repo},
    };

    #[test]
    fn a_record_keeps_each_step_and_a_later_one_replaces_the_same_step() {
        let base = ScratchDir::new("deploy-record");
        update_record(&base, "weather", 41, |r| {
            r.dev_test = Some(Step {
                state: "testing".into(),
                summary: String::new(),
                commit: Some("abc1234".into()),
                at: 10,
                ..Step::default()
            });
            Ok(())
        })
        .unwrap();
        update_record(&base, "weather", 41, |r| {
            r.services.entry("api".into()).or_default().insert(
                "verify".into(),
                Step {
                    state: "ok".into(),
                    summary: "No new errors.".into(),
                    build: Some(13),
                    at: 20,
                    ..Step::default()
                },
            );
            Ok(())
        })
        .unwrap();
        let record = update_record(&base, "weather", 41, |r| {
            r.dev_test.as_mut().unwrap().state = "passed".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(record.version, RECORD_VERSION);
        assert_eq!(record.dev_test.as_ref().unwrap().state, "passed");
        assert_eq!(record.services["api"]["verify"].build, Some(13));
        assert_eq!(read_record(&base, "weather", 41).unwrap(), record);
        // Another merge request is a file of its own, empty until written.
        let other = read_record(&base, "weather", 42).unwrap();
        assert_eq!((other.mr, other.services.len()), (42, 0));
        assert!(!record_path(&base, "weather", 42).exists());
    }

    #[test]
    fn an_order_is_the_agents_list_and_asking_again_keeps_it_shown() {
        assert_eq!(
            placed("scheduler= applies migration 44 ").unwrap(),
            Placed {
                unit: "scheduler".into(),
                why: "applies migration 44".into()
            }
        );
        assert_eq!(placed("api").unwrap().why, "");
        assert!(placed("=why").is_err());
        assert!(placed("two words=why").is_err());
        let recorded = Step {
            state: "recorded".into(),
            commit: Some("c2c2c2c".into()),
            units: vec![
                placed("scheduler=migrations").unwrap(),
                placed("api=last").unwrap(),
            ],
            manual: vec!["before api: set EXPORT_REGION=1".into()],
            at: 10,
            ..Step::default()
        };
        let mut record = Record::default();
        put_order(&mut record, recorded.clone());
        assert_eq!(record.order.as_ref().unwrap(), &recorded);
        put_order(
            &mut record,
            Step {
                state: "asked".into(),
                commit: Some("d4d4d4d".into()),
                at: 20,
                ..Step::default()
            },
        );
        let asked = record.order.as_ref().unwrap();
        assert_eq!((asked.state.as_str(), asked.at), ("asked", 20));
        assert_eq!(asked.units, recorded.units, "the last order stays shown");
        assert_eq!(
            asked.commit.as_deref(),
            Some("c2c2c2c"),
            "with the commit it was investigated at"
        );
        put_order(
            &mut record,
            Step {
                state: "recorded".into(),
                units: vec![placed("api=alone now").unwrap()],
                at: 30,
                ..Step::default()
            },
        );
        assert_eq!(record.order.as_ref().unwrap().units.len(), 1);
        assert!(record.order.as_ref().unwrap().manual.is_empty());
        assert!(check_step("order", "recorded", None).is_ok());
        assert!(check_step("order", "recorded", Some("api")).is_err());
        assert!(check_step("order", "ok", None).is_err());
    }

    #[test]
    fn a_folder_finds_the_merge_request_it_was_tied_to_last() {
        let base = ScratchDir::new("deploy-link");
        for (mr, at) in [(7, 100), (9, 300), (8, 200)] {
            update_record(&base, "weather", mr, |r| {
                r.folders.insert("/w/fix".into(), at);
                Ok(())
            })
            .unwrap();
        }
        update_record(&base, "weather", 10, |r| {
            r.folders.insert("/w/other".into(), 900);
            Ok(())
        })
        .unwrap();
        assert_eq!(linked_mr(&base, "weather", "/w/fix"), Some(9));
        assert_eq!(linked_mr(&base, "weather", "/w/none"), None);
        assert_eq!(linked_mr(&base, "elsewhere", "/w/fix"), None);
    }

    #[test]
    fn steps_take_their_own_states_and_a_service_only_where_they_need_one() {
        assert!(check_step("dev-test", "passed", None).is_ok());
        assert!(check_step("verify", "regressions", Some("api")).is_ok());
        assert!(check_step("watch", "watching", Some("api")).is_ok());
        assert!(check_step("deploy", "started", Some("api")).is_ok());
        for (step, state, service, says) in [
            ("dev-test", "ok", None, "takes testing, passed, failed"),
            ("dev-test", "passed", Some("api"), "with no --service"),
            ("verify", "ok", None, "needs --service"),
            ("deploy-prod", "started", Some("api"), "--step takes"),
        ] {
            let error = check_step(step, state, service).unwrap_err().to_string();
            assert!(error.contains(says), "{error}");
        }
    }

    #[test]
    fn a_summary_is_two_lines_at_most_and_cut_to_its_limit() {
        assert_eq!(summary_of("  one\n\n two \nthree"), "one\ntwo");
        let long = "x".repeat(SUMMARY_MAX + 50);
        let cut = summary_of(&long);
        assert_eq!(cut.chars().count(), SUMMARY_MAX);
        assert!(cut.ends_with('…'));
    }

    #[test]
    fn a_project_is_named_by_its_primary_checkout_from_any_worktree() {
        let scratch = ScratchDir::new("deploy-project");
        let repo = git_repo(&scratch.join("weather"));
        let worktree = scratch.join("wt-fix");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "fix",
                worktree.to_str().unwrap(),
            ],
        );
        let (name, top) = project_of(Some(worktree.to_str().unwrap())).unwrap();
        assert_eq!(name, "weather");
        assert_eq!(
            fs::canonicalize(top.unwrap()).unwrap(),
            fs::canonicalize(&worktree).unwrap()
        );
        assert_eq!(
            project_of(Some("weather")).unwrap(),
            ("weather".into(), None)
        );
        assert!(project_of(Some("no/such/place")).is_err());
    }

    /// A core with one terminal, whose box holds `draft`, keeping what was
    /// typed.
    struct FakeCore {
        terminal: Option<Terminal>,
        draft: Option<bool>,
        sent: RefCell<Vec<(String, String)>>,
    }

    impl TellCore for FakeCore {
        fn find(&self, address: &str) -> Result<Option<Terminal>> {
            Ok(self.terminal.clone().filter(|t| t.address == address))
        }
        fn holds_draft(&self, _terminal: &Terminal, harness: &Harness) -> Option<bool> {
            assert_eq!(harness, &Harness::Claude);
            self.draft
        }
        fn send(&self, address: &str, text: &str) -> Result<()> {
            self.sent.borrow_mut().push((address.into(), text.into()));
            Ok(())
        }
    }

    fn agent(state: &str, status: Option<&str>) -> Terminal {
        serde_json::from_value(serde_json::json!({
            "address": "t3",
            "state": state,
            "status": status.map(|s| serde_json::json!({"state": s, "app": "claude-code"})),
        }))
        .unwrap()
    }

    #[test]
    fn a_tell_types_into_an_agent_once_and_never_into_a_draft_or_a_shell() {
        let core = FakeCore {
            terminal: Some(agent("live", Some("working"))),
            draft: Some(false),
            sent: RefCell::default(),
        };
        let told = tell(&core, "t3", "  [deploy] Go.\n").unwrap();
        assert_eq!(
            told,
            Told {
                sent: true,
                terminal: "t3".into(),
                note: None
            }
        );
        assert_eq!(
            core.sent.borrow().as_slice(),
            [("t3".into(), "[deploy] Go.".into())]
        );

        let drafting = FakeCore {
            draft: Some(true),
            ..core
        };
        let error = tell(&drafting, "t3", "[deploy] Go.")
            .unwrap_err()
            .to_string();
        assert!(error.contains("holds a draft"), "{error}");
        assert_eq!(drafting.sent.borrow().len(), 1);

        let unread = FakeCore {
            draft: None,
            sent: RefCell::default(),
            ..drafting
        };
        let told = tell(&unread, "t3", "[deploy] Go.").unwrap();
        assert!(told.note.unwrap().contains("typed anyway"));

        for terminal in [agent("live", None), agent("finished", Some("idle"))] {
            let core = FakeCore {
                terminal: Some(terminal),
                draft: Some(false),
                sent: RefCell::default(),
            };
            assert!(tell(&core, "t3", "[deploy] Go.").is_err());
            assert!(core.sent.borrow().is_empty());
        }
        assert!(tell(&unread, "t9", "[deploy] Go.").is_err());
        assert!(tell(&unread, "t3", "   ").is_err());
    }

    #[test]
    fn the_harness_is_corgis_label_else_what_the_agent_reports() {
        let mut terminal = agent("live", Some("idle"));
        assert_eq!(harness_of(&terminal), Harness::Claude);
        terminal.status = Some(Status {
            state: "idle".into(),
            kind: None,
            msg: String::new(),
            app: "codex".into(),
        });
        assert_eq!(harness_of(&terminal), Harness::Codex);
        terminal
            .labels
            .insert(HARNESS_LABEL.into(), "claude".into());
        assert_eq!(harness_of(&terminal), Harness::Claude);
    }
}
