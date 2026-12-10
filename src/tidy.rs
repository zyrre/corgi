//! `corgi tidy`: a fresh agent that reads a project's supervisor state, the
//! user's agent memory for the project and the repository's agent docs, and
//! writes a numbered proposal of clean-ups to `tidy/` in the state
//! directory. It changes nothing else; the supervisor shows the list to the
//! user and applies only the items they pick (`corgi role tidy`).
//!
//! The run is a worker on hc in the project's primary checkout, labelled
//! [`crate::hc::TIDY_LABEL`] with its proposal's path: that label is how a
//! second run is refused while one has not written its proposal, and how the
//! daemon's wake for its stop says where the proposal is.

use std::path::{Path, PathBuf};

use crate::{
    model::{Agent, AgentState},
    supervisor::WAKE_PREFIX,
    time::utc_stamp,
};

/// The tidy agent's task, with the placeholders [`task`] fills in.
const TASK: &str = include_str!("../supervisor/TIDY.md");

/// How the supervisor applies a proposal, which `corgi role tidy` prints;
/// the placeholders of the role.
pub const REVIEW: &str = include_str!("../supervisor/TIDY-REVIEW.md");

/// The proposals' folder in a supervisor's state directory.
pub const TIDY_DIR: &str = "tidy";

/// The token a tidy run's [`crate::hc::TIDY_LABEL`] is read as: the path of
/// its proposal.
pub const TIDY_TOKEN: &str = "tidy";

/// Where a tidy run started at `now` (Unix seconds) writes its proposal:
/// `tidy/<YYYYMMDD-HHMMSS>.md` (UTC) in the state directory `state_dir`.
pub fn proposal_path(state_dir: &Path, now: u64) -> PathBuf {
    state_dir
        .join(TIDY_DIR)
        .join(format!("{}.md", utc_stamp(now)))
}

/// The folder Claude Code keeps its memory of the project at `root` in,
/// under its configuration directory `claude_dir`: `projects/<root with
/// every separator and dot a dash>/memory`, as it names a project's folder
/// (see [`crate::session::locate::claude_project_dir`]).
pub fn claude_memory_dir(claude_dir: &Path, root: &str) -> PathBuf {
    crate::session::locate::claude_project_dir(claude_dir, root).join("memory")
}

/// What the task says of the user's agent memory for the project, given
/// the Claude Code memory folders that exist (`found`) and the one it would
/// be in (`expected`).
fn memory_text(found: &[PathBuf], expected: &Path) -> String {
    match found {
        [] => format!(
            "none found (Claude Code would keep it in `{}`). Skip this source.",
            expected.display()
        ),
        folders => {
            let named: Vec<String> = folders
                .iter()
                .map(|folder| format!("`{}`", folder.display()))
                .collect();
            format!(
                "Claude Code's, in {}: `MEMORY.md` is its index (one line per memory), and \
                 each other file holds one fact, with `name`, `description` and `type` in its \
                 front matter. Read it, never write it.",
                named.join(" and ")
            )
        }
    }
}

/// What a tidy run's task is filled in with.
pub struct TaskInput<'a> {
    /// The project's primary checkout.
    pub root: &'a str,
    /// The project's name, its directory's.
    pub name: &'a str,
    pub state_dir: &'a Path,
    pub proposal: &'a Path,
    pub corgi_bin: &'a Path,
    /// The Claude Code memory folders of the project that exist.
    pub memory: &'a [PathBuf],
    /// The one it would be in, named when none exists.
    pub expected_memory: &'a Path,
}

/// The tidy agent's task: [`TASK`] filled in. Its first line is the task's
/// title, `Tidy: propose a clean-up of <name>'s memory`, which `fleet` and
/// the Projects list show.
pub fn task(input: &TaskInput<'_>) -> String {
    TASK.replace("{{name}}", input.name)
        .replace("{{project}}", input.root)
        .replace("{{state}}", &input.state_dir.to_string_lossy())
        .replace("{{proposal}}", &input.proposal.to_string_lossy())
        .replace("{{corgi}}", &input.corgi_bin.to_string_lossy())
        .replace(
            "{{memory}}",
            &memory_text(input.memory, input.expected_memory),
        )
}

/// The proposal a tidy run is to write, if `agent` is one.
pub fn proposal_of(agent: &Agent) -> Option<&Path> {
    agent.info.tokens.get(TIDY_TOKEN).map(Path::new)
}

/// The tidy run of the project at `root` among `agents` that is still going,
/// which a new one must wait for: one that is not resting yet, or rests
/// without having written its proposal (`written` says whether a file
/// exists). A finished run whose terminal is still open is no reason to wait.
pub fn running<'a>(
    agents: &'a [Agent],
    root: &str,
    written: impl Fn(&Path) -> bool,
) -> Option<&'a Agent> {
    agents.iter().find(|agent| {
        agent.project_root == root
            && proposal_of(agent).is_some_and(|proposal| {
                !(matches!(agent.info.state, AgentState::Done | AgentState::Idle)
                    && written(proposal))
            })
    })
}

/// Why `corgi tidy` refuses to start while `running` goes on, with what to do.
pub fn running_refusal(running: &Agent, root: &str) -> String {
    let name = running.info.display_name();
    let proposal = proposal_of(running).map_or_else(String::new, |p| p.display().to_string());
    format!(
        "a tidy run of {root} is still going: {name} ({}, hc terminal {}), which has not written \
         {proposal} yet. Wait for it to stop, or close it first with corgi close {name} \
         --project {root}",
        running.info.state.label().to_lowercase(),
        running.info.address
    )
}

/// The line that tells a supervisor its tidy run `name` stopped resting
/// (`state`, lowercase): its proposal is ready at `proposal` and `corgi role
/// tidy` says what to do with it, or, when the run wrote no file there,
/// where to look for why.
pub fn wake_message(
    corgi_bin: &Path,
    name: &str,
    state: &str,
    root: &str,
    proposal: &Path,
    written: bool,
) -> String {
    let corgi = corgi_bin.display();
    if written {
        format!(
            "{WAKE_PREFIX} {name}, a tidy run, is {state}: its proposal is ready, {}. Nothing is \
             changed until the user picks items. Run: {corgi} role tidy {root}",
            proposal.display()
        )
    } else {
        format!(
            "{WAKE_PREFIX} {name}, a tidy run, is {state} but wrote no proposal at {}. Run: \
             {corgi} report {name}",
            proposal.display()
        )
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use crate::model::AgentInfo;

    use super::*;

    fn tidy_agent(root: &str, state: AgentState, proposal: &str) -> Agent {
        Agent {
            info: AgentInfo {
                name: Some("tidy-weather".into()),
                address: "t9".into(),
                state,
                tokens: BTreeMap::from([(TIDY_TOKEN.to_string(), proposal.to_string())]),
                ..AgentInfo::default()
            },
            project_root: root.into(),
            ..Agent::default()
        }
    }

    #[test]
    fn a_proposal_is_named_by_its_start_in_utc_in_the_tidy_folder() {
        // 2026-12-10 15:30:05 UTC.
        assert_eq!(
            proposal_path(Path::new("/state/corgi/supervisors/weather"), 1_796_916_605),
            Path::new("/state/corgi/supervisors/weather/tidy/20261210-153005.md")
        );
    }

    #[test]
    fn claude_codes_memory_folder_is_named_after_the_project_root_with_dashes() {
        assert_eq!(
            claude_memory_dir(
                Path::new("/home/jane/.claude"),
                "/home/jane.doe/repos/weather"
            ),
            Path::new("/home/jane/.claude/projects/-home-jane-doe-repos-weather/memory")
        );
    }

    #[test]
    fn the_task_names_the_project_its_state_its_proposal_and_its_memory() {
        let memory = [PathBuf::from("/c/projects/-repos-weather/memory")];
        let input = TaskInput {
            root: "/repos/weather",
            name: "weather",
            state_dir: Path::new("/state/supervisors/weather"),
            proposal: Path::new("/state/supervisors/weather/tidy/20261210-153005.md"),
            corgi_bin: Path::new("/opt/corgi"),
            memory: &memory,
            expected_memory: &memory[0],
        };
        let text = task(&input);
        // The first line is the task title fleet and the Projects list show.
        assert_eq!(
            crate::hc::launch::task_title(&text),
            "Tidy: propose a clean-up of weather's memory"
        );
        assert!(!text.contains("{{"), "a placeholder is left: {text}");
        for expected in [
            "Write one file only: your proposal, `/state/supervisors/weather/tidy/20261210-153005.md`",
            "**The supervisor's state**, `/state/supervisors/weather`",
            "Claude Code's, in `/c/projects/-repos-weather/memory`",
            "`/opt/corgi fleet` run in `/repos/weather`",
            "# Tidy proposal: weather, <YYYY-MM-DD HH:MM UTC>",
            "Supersedes:",
            "\"apply 1, 3, 7-12\"",
        ] {
            assert!(text.contains(expected), "{expected:?} missing");
        }
        // Without a memory folder, the task says where it would be.
        let text = task(&TaskInput {
            memory: &[],
            ..input
        });
        assert!(text.contains(
            "none found (Claude Code would keep it in `/c/projects/-repos-weather/memory`)"
        ));
    }

    #[test]
    fn the_role_names_tidy_and_says_how_to_apply_a_proposal_on_demand() {
        assert!(crate::supervisor::ROLE.contains(
            "| `{{corgi}} tidy <project dir>` | Only when the user asks: a fresh agent proposes"
        ));
        assert!(crate::supervisor::ROLE.contains("`notes/`, `tidy/` and handover notes"));
        let review =
            crate::supervisor::role_part(REVIEW, Path::new("/opt/corgi"), Path::new("/state"));
        assert!(!review.contains("{{"), "{review}");
        for expected in [
            "`/state/tidy/<YYYYMMDD-HHMMSS>.md`",
            "`/opt/corgi digest <project dir> --show tidy/<file>`",
            "Never apply an item the user did not pick",
            "`Applied YYYY-MM-DD: 1, 3, 7-12. Skipped: 4 (changed since). Declined: the rest.`",
            "Repository items: never yourself.",
        ] {
            assert!(review.contains(expected), "{expected:?} missing");
        }
        // The task tells the next run to read those Applied lines.
        assert!(TASK.contains("with the `Applied` line the supervisor\n     added to each"));
    }

    #[test]
    fn a_run_goes_on_until_it_rests_with_its_proposal_written() {
        let proposal = "/state/tidy/20261210-153005.md";
        let written = |path: &Path| path == Path::new(proposal);
        let nothing = |_: &Path| false;
        let root = "/repos/weather";
        for state in [
            AgentState::Working,
            AgentState::Blocked,
            AgentState::Unknown,
        ] {
            let agents = [tidy_agent(root, state, proposal)];
            assert!(running(&agents, root, written).is_some(), "{state:?}");
        }
        for state in [AgentState::Done, AgentState::Idle] {
            let agents = [tidy_agent(root, state, proposal)];
            // Resting with its proposal written: finished.
            assert!(running(&agents, root, written).is_none(), "{state:?}");
            // Resting without one: it may still be at it, or failed; either
            // way it is the user's to look at before another starts.
            assert!(running(&agents, root, nothing).is_some(), "{state:?}");
        }
        // Another project's run, or a worker that is no tidy run, is no reason.
        let other = [tidy_agent("/repos/radar", AgentState::Working, proposal)];
        assert!(running(&other, root, nothing).is_none());
        let mut worker = tidy_agent(root, AgentState::Working, proposal);
        worker.info.tokens.clear();
        assert!(running(&[worker], root, nothing).is_none());

        let agents = [tidy_agent(root, AgentState::Working, proposal)];
        let refusal = running_refusal(running(&agents, root, nothing).unwrap(), root);
        assert_eq!(
            refusal,
            "a tidy run of /repos/weather is still going: tidy-weather (working, hc terminal t9), \
             which has not written /state/tidy/20261210-153005.md yet. Wait for it to stop, or \
             close it first with corgi close tidy-weather --project /repos/weather"
        );
    }

    #[test]
    fn the_wake_names_the_proposal_and_the_role_part_or_says_none_was_written() {
        let proposal = Path::new("/state/tidy/20261210-153005.md");
        assert_eq!(
            wake_message(
                Path::new("/opt/corgi"),
                "tidy-weather",
                "done",
                "/repos/weather",
                proposal,
                true
            ),
            "[Corgi] tidy-weather, a tidy run, is done: its proposal is ready, \
             /state/tidy/20261210-153005.md. Nothing is changed until the user picks items. \
             Run: /opt/corgi role tidy /repos/weather"
        );
        assert_eq!(
            wake_message(
                Path::new("/opt/corgi"),
                "tidy-weather",
                "idle",
                "/repos/weather",
                proposal,
                false
            ),
            "[Corgi] tidy-weather, a tidy run, is idle but wrote no proposal at \
             /state/tidy/20261210-153005.md. Run: /opt/corgi report tidy-weather"
        );
    }
}
