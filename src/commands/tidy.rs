//! `corgi tidy`: starts a fresh agent that proposes a clean-up of a
//! project's memory (see [`crate::tidy`]).

use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail};

use crate::{
    harness::{
        EFFORT_LEVELS, Harness, claude_config_dirs, codex_supervisor_flags, default_harness,
    },
    hc::{self, HcClient},
    launch::{Checkout, LaunchPlan, Role},
    model::Agent,
    paths::{dir_name, is_home},
    supervisor,
    tidy::{self, TaskInput},
    time::unix_now,
};

use super::{
    existing_project_dir,
    launch::{Said, free_name, launched_json, print_launch, project_lock},
    project_root_of,
};

pub const TIDY_USAGE: &str = "\
Usage: corgi tidy [PROJECT] [OPTIONS]

Starts a fresh agent that reads what Corgi keeps for PROJECT's supervisor
(default: the project containing the current directory): its decisions,
ledger, briefs, reports, inbox, handover notes, notes, questions and
backlog, with your agent memory for the project, the repository's agent
docs, its history and its code. It writes a numbered list of proposed
clean-ups (drift, work already done, duplicates, stale entries, missing
links) to tidy/<YYYYMMDD-HHMMSS>.md in the supervisor's state directory, and
changes nothing else. When it stops, the supervisor shows you the list and
applies only the items you pick.

The agent runs in the project's primary checkout, which it only reads, as a
tab of the project's space, with the task \"Tidy: propose a clean-up of
<project>'s memory\". A second run is refused while one has not written its
proposal.

Options:
  --project PATH   The project, instead of PROJECT
  --harness KIND   claude, codex or opencode (default: the supervisor's own,
                   else the one corgi spawn would choose)
  --model MODEL    Model to start on (default: the harness's own setting)
  --effort LEVEL   low, medium, high, xhigh, or max (Codex and Claude Code)
  --json           Print the started agent as JSON, with its \"proposal\"";

/// What `corgi tidy` was asked for.
#[derive(Debug, Default, PartialEq, Eq)]
struct TidyOptions {
    project: Option<String>,
    harness: Option<Harness>,
    model: String,
    effort: String,
    json: bool,
}

fn parse_tidy_options(args: &[String]) -> Result<TidyOptions> {
    let mut options = TidyOptions::default();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let mut value = || {
            args.next()
                .cloned()
                .with_context(|| format!("{arg} needs a value"))
        };
        match arg.as_str() {
            "--project" => options.project = Some(value()?),
            "--harness" => options.harness = Some(Harness::from_typed(&value()?)),
            "--model" => options.model = value()?.trim().to_string(),
            "--effort" => options.effort = value()?.trim().to_lowercase(),
            "--json" => options.json = true,
            positional if !positional.starts_with('-') && options.project.is_none() => {
                options.project = Some(positional.to_string());
            }
            other => bail!("unknown option or argument {other:?}\n\n{TIDY_USAGE}"),
        }
    }
    anyhow::ensure!(
        options.effort.is_empty() || EFFORT_LEVELS.contains(&options.effort.as_str()),
        "--effort must be one of {}",
        EFFORT_LEVELS.join(", ")
    );
    Ok(options)
}

/// The harness a tidy run starts on: the one asked for, else the
/// supervisor's (the running one's, else the one it was last launched
/// with), else the default.
fn tidy_harness(
    requested: Option<Harness>,
    supervisor: Option<Harness>,
    launched: Option<Harness>,
    default: impl FnOnce() -> Harness,
) -> Harness {
    requested
        .or(supervisor)
        .or(launched)
        .unwrap_or_else(default)
}

/// The arguments that let a tidy run on `harness` write its proposal in the
/// state directory `state_dir`, outside the checkout it runs in, as a
/// supervisor may.
fn tidy_args(harness: &Harness, state_dir: &Path) -> Vec<String> {
    match harness {
        Harness::Claude => vec!["--add-dir".into(), state_dir.to_string_lossy().into_owned()],
        Harness::Codex => codex_supervisor_flags(state_dir),
        _ => Vec::new(),
    }
}

/// Why the project at `root`, with its supervisor's state in `state_dir`,
/// has nothing to tidy, if it has not.
fn nothing_to_tidy(root: &Path, state_dir: &Path) -> Option<String> {
    if is_home(root) {
        return Some(
            "The home directory is not a project, so it has no supervisor memory to tidy".into(),
        );
    }
    (!state_dir.is_dir()).then(|| {
        format!(
            "{} has no supervisor memory to tidy: {} does not exist",
            root.display(),
            state_dir.display()
        )
    })
}

/// `corgi tidy`: starts a tidy run for a project and says where its
/// proposal will be.
pub fn tidy_command(args: &[String]) -> Result<()> {
    let options = parse_tidy_options(args)?;
    let project = existing_project_dir(options.project.as_deref())?;
    let root = if is_home(&project) {
        project.to_string_lossy().into_owned()
    } else {
        project_root_of(&project)
    };
    let state_dir = supervisor::state_dir(&root)?;
    // Refused before hc is asked anything.
    if let Some(refusal) = nothing_to_tidy(Path::new(&root), &state_dir) {
        bail!(refusal);
    }
    let client = HcClient::from_env()?;
    // Held until the run has started, so that a second tidy finds it.
    let _lock = project_lock("tidy", &root, || {
        eprintln!("Waiting for another corgi tidy of {root} to finish starting…");
    })?;
    let agents = hc::agents::agents(&client)?;
    if let Some(running) = tidy::running(&agents, &root, Path::is_file) {
        bail!(tidy::running_refusal(running, &root));
    }
    let harness = tidy_harness(
        options.harness,
        running_supervisor(&agents, &root).map(|agent| agent.info.harness()),
        supervisor::saved_launch(&state_dir).map(|launch| Harness::from_kind(&launch.kind)),
        default_harness,
    );
    anyhow::ensure!(
        options.effort.is_empty() || harness.supports_effort(),
        "{harness} has no effort control; only codex and claude take --effort"
    );
    let proposal = tidy::proposal_path(&state_dir, unix_now());
    if let Some(dir) = proposal.parent() {
        fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let project_name = dir_name(&root).unwrap_or(supervisor::UNNAMED_PROJECT);
    let memory_dirs: Vec<PathBuf> = claude_config_dirs()
        .iter()
        .map(|dir| tidy::claude_memory_dir(dir, &root))
        .collect();
    let found: Vec<PathBuf> = memory_dirs
        .iter()
        .filter(|dir| dir.is_dir())
        .cloned()
        .collect();
    let expected = memory_dirs
        .last()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("~/.claude/projects/<project>/memory"));
    let corgi_bin = supervisor::corgi_bin()?;
    let prompt = tidy::task(&TaskInput {
        root: &root,
        name: project_name,
        state_dir: &state_dir,
        proposal: &proposal,
        corgi_bin: &corgi_bin,
        memory: &found,
        expected_memory: &expected,
    });
    let plan = LaunchPlan {
        name: free_name(&client, &format!("tidy-{project_name}"), true)?,
        extra_args: tidy_args(&harness, &state_dir),
        harness,
        model: options.model,
        effort: options.effort,
        prompt,
        project: PathBuf::from(&root),
        checkout: Checkout::ProjectRoot,
        role: Role::Worker,
        request_id: None,
        tidy: Some(proposal.clone()),
    };
    let launched = hc::launch::launch_worker(&client, &plan, &root, &mut Said)?;
    if options.json {
        let mut json = launched_json(&plan, &launched);
        json["proposal"] = proposal.to_string_lossy().into_owned().into();
        return print_launch(&json);
    }
    println!(
        "Started {} ({}) {}. It only reads the checkout.\nIts proposal will be written to {}.\n\
         When it stops, the supervisor shows you the list and applies only the items you pick.",
        launched.name,
        plan.harness,
        launched.location,
        proposal.display()
    );
    Ok(())
}

/// The supervisor of the project at `root` among `agents`, if one runs.
fn running_supervisor<'a>(agents: &'a [Agent], root: &str) -> Option<&'a Agent> {
    agents
        .iter()
        .find(|agent| agent.supervisor && !agent.exited && agent.project_root == root)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn tidy_takes_a_project_and_spawns_choices_of_harness_model_and_effort() {
        assert_eq!(parse_tidy_options(&[]).unwrap(), TidyOptions::default());
        assert_eq!(
            parse_tidy_options(&args(
                "~/repos/weather --harness Codex --model gpt-6 --effort HIGH --json"
            ))
            .unwrap(),
            TidyOptions {
                project: Some("~/repos/weather".into()),
                harness: Some(Harness::Codex),
                model: "gpt-6".into(),
                effort: "high".into(),
                json: true,
            }
        );
        assert_eq!(
            parse_tidy_options(&args("--project /repos/weather"))
                .unwrap()
                .project
                .as_deref(),
            Some("/repos/weather")
        );
        for bad in [
            "--model",
            "--effort extreme",
            "/repos/a /repos/b",
            "--project /repos/a /repos/b",
            "--checkout worktree",
            "--request-id x",
            "--name tidy",
        ] {
            assert!(
                parse_tidy_options(&args(bad)).is_err(),
                "{bad} was accepted"
            );
        }
    }

    #[test]
    fn a_tidy_run_is_on_the_supervisors_harness_unless_another_is_asked_for() {
        let default = || Harness::OpenCode;
        assert_eq!(
            tidy_harness(None, Some(Harness::Codex), Some(Harness::Claude), default),
            Harness::Codex
        );
        // No supervisor running: the one it was last launched on.
        assert_eq!(
            tidy_harness(None, None, Some(Harness::Codex), default),
            Harness::Codex
        );
        assert_eq!(tidy_harness(None, None, None, default), Harness::OpenCode);
        assert_eq!(
            tidy_harness(Some(Harness::Claude), Some(Harness::Codex), None, default),
            Harness::Claude
        );
    }

    #[test]
    fn a_tidy_run_may_write_in_the_state_directory_on_its_harness() {
        let state = Path::new("/state/supervisors/weather");
        assert_eq!(
            tidy_args(&Harness::Claude, state),
            ["--add-dir", "/state/supervisors/weather"]
        );
        let codex = tidy_args(&Harness::Codex, state);
        assert!(
            codex
                .windows(2)
                .any(|pair| pair == ["--add-dir", "/state/supervisors/weather"]),
            "{codex:?}"
        );
        assert!(tidy_args(&Harness::OpenCode, state).is_empty());
    }

    #[test]
    fn a_project_without_supervisor_memory_or_home_has_nothing_to_tidy() {
        let scratch = crate::test_support::ScratchDir::new("cli-tidy");
        let state = scratch.join("state/supervisors/weather");
        let root = scratch.join("weather");
        fs::create_dir_all(&root).unwrap();
        let refusal = nothing_to_tidy(&root, &state).expect("no state yet");
        assert!(
            refusal.contains("has no supervisor memory to tidy"),
            "{refusal}"
        );
        fs::create_dir_all(&state).unwrap();
        assert_eq!(nothing_to_tidy(&root, &state), None);
        if let Some(home) = crate::paths::home().filter(|home| home.is_dir()) {
            let refusal = nothing_to_tidy(&home, &state).expect("home is no project");
            assert!(refusal.contains("not a project"), "{refusal}");
        }
    }

    #[test]
    fn tidy_refuses_a_project_with_no_supervisor_before_asking_herdr() {
        let scratch = crate::test_support::ScratchDir::new("cli-tidy-none");
        let project = scratch.join("no-such-supervisor-for-tidy-7f3a");
        fs::create_dir_all(&project).unwrap();
        let refused = tidy_command(&[project.to_string_lossy().into_owned()])
            .expect_err("no supervisor memory");
        assert!(
            refused
                .to_string()
                .contains("has no supervisor memory to tidy"),
            "{refused}"
        );
    }
}
