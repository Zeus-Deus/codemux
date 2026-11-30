//! `codemux owner passphrase …`: turn the optional owner lock on, change its
//! passphrase, or turn it off.
//!
//! With Codemux running, these go to the control socket as Admin requests:
//! agent processes are refused, and with the lock on the server needs the
//! current passphrase. With nothing running they edit the verifier file
//! directly under the layout lock, which is no more than anyone with this OS
//! account can already do to that file.
//!
//! Every passphrase is read at a hidden terminal prompt, never from an
//! argument, the environment or piped input, and is not remembered.

use clap::Subcommand;
use serde_json::{json, Value};

use crate::control::{send_control_request, send_control_request_with_proof, ControlRequest, ControlResponse};
use crate::owner_auth::{self, OwnerProof};

#[derive(Subcommand)]
pub enum OwnerCommand {
    /// Manage the owner passphrase that separate `codemux` processes need
    /// for changes when the owner lock is on
    Passphrase {
        #[command(subcommand)]
        command: PassphraseCommand,
    },
}

#[derive(Subcommand)]
pub enum PassphraseCommand {
    /// Show whether the owner lock is on.
    Status,
    /// Turn the owner lock on by choosing a passphrase. From then on a
    /// separate `codemux` process can only read until it is given the
    /// passphrase at a hidden prompt, once per command.
    Set,
    /// Replace the passphrase. Asks for the current one first.
    Change,
    /// Turn the owner lock off. Asks for the current passphrase.
    Clear,
}

pub async fn run(command: OwnerCommand) -> Result<(), String> {
    let OwnerCommand::Passphrase { command } = command;
    if crate::control::control_server_reachable() {
        online(command).await
    } else {
        offline(command)
    }
}

fn new_passphrase() -> Result<String, String> {
    let first = owner_auth::prompt("New owner passphrase: ")?;
    owner_auth::check_new_passphrase(&first)?;
    let again = owner_auth::prompt("Repeat the new owner passphrase: ")?;
    if first != again {
        return Err("The passphrases do not match; nothing was changed.".into());
    }
    Ok(first)
}

fn confirm_clear() -> Result<(), String> {
    use std::io::{BufRead, Write};
    eprint!("Turn the owner lock off? Separate processes will get owner access without a passphrase. [y/N] ");
    let _ = std::io::stderr().flush();
    let mut answer = String::new();
    std::io::stdin().lock().read_line(&mut answer).map_err(|error| error.to_string())?;
    if matches!(answer.trim(), "y" | "Y" | "yes") {
        Ok(())
    } else {
        Err("The owner lock stays on.".into())
    }
}

fn data(response: ControlResponse) -> Result<Value, String> {
    if response.ok {
        Ok(response.data.unwrap_or(Value::Null))
    } else {
        Err(response.error.unwrap_or_else(|| "The running Codemux refused the request".into()))
    }
}

/// The lock's state, and whether the running server lets this process
/// manage it. Asked before any prompt, so a process that will be refused
/// (an agent) is never asked for a passphrase.
struct Standing {
    enabled: bool,
    may_manage: bool,
}

async fn standing() -> Result<Standing, String> {
    let status = data(send_control_request(ControlRequest { command: "owner_lock_status".into(), params: json!({}) }).await?)?;
    if let Some(reason) = status["damaged"].as_str() {
        return Err(format!("The owner lock is on but cannot be checked: {reason}. Stop Codemux, then remove that file to turn the lock off."));
    }
    let may_manage = match status["caller"].as_str() {
        Some("owner" | "needs_passphrase") => true,
        Some(_) => false,
        // A running Codemux without the owner lock: it cannot store one.
        None => return Err("The running Codemux is older than this `codemux` command and has no owner lock. Restart it with the updated version.".into()),
    };
    Ok(Standing { enabled: status["enabled"].as_bool().unwrap_or(false), may_manage })
}

const REFUSED: &str = "admin_refused: This process runs under a Codemux agent, so it cannot manage the owner lock. Run the command in your own terminal.";

async fn online(command: PassphraseCommand) -> Result<(), String> {
    let Standing { enabled, may_manage } = standing().await?;
    if !may_manage && !matches!(command, PassphraseCommand::Status) {
        return Err(REFUSED.into());
    }
    match command {
        PassphraseCommand::Status => print_status(enabled)?,
        PassphraseCommand::Set => {
            if enabled {
                return Err("An owner passphrase is already set. Use `codemux owner passphrase change`.".into());
            }
            let verifier = owner_auth::hash_passphrase(&new_passphrase()?)?;
            // With the lock off this is an ordinary owner request; the server
            // still refuses it to agent processes.
            data(send_control_request(ControlRequest {
                command: "owner_lock_set".into(),
                params: json!({ "verifier": verifier }),
            }).await?)?;
            println!("✓ The owner lock is on. Separate `codemux` processes now ask for the passphrase before changes.");
        }
        PassphraseCommand::Change => {
            if !enabled {
                return Err("No owner passphrase is set. Use `codemux owner passphrase set`.".into());
            }
            let current = OwnerProof::new(owner_auth::prompt("Current owner passphrase: ")?);
            let verifier = owner_auth::hash_passphrase(&new_passphrase()?)?;
            data(send_control_request_with_proof(ControlRequest {
                command: "owner_lock_set".into(),
                params: json!({ "verifier": verifier, "replace": true }),
            }, current).await?)?;
            println!("✓ The owner passphrase was changed.");
        }
        PassphraseCommand::Clear => {
            if !enabled {
                println!("The owner lock is already off.");
                return Ok(());
            }
            let current = OwnerProof::new(owner_auth::prompt("Current owner passphrase: ")?);
            confirm_clear()?;
            data(send_control_request_with_proof(
                ControlRequest { command: "owner_lock_clear".into(), params: json!({}) },
                current,
            ).await?)?;
            println!("✓ The owner lock is off.");
        }
    }
    Ok(())
}

/// No backend is running, so nothing enforces or caches the lock. The
/// prompts run first, without holding the layout lock (a backend may start
/// meanwhile). The change is then made under the layout lock, which every
/// offline lock change takes, and only if the file still holds exactly the
/// verifier the prompts were checked against. A process that says it runs
/// under an agent is refused.
fn offline(command: PassphraseCommand) -> Result<(), String> {
    if std::env::var_os(crate::control_identity::AGENT_PROCESS_ENV).is_some() {
        return Err("Agent processes cannot manage the owner lock.".into());
    }
    let checked = owner_auth::read_stored();
    let (next, done) = match command {
        PassphraseCommand::Status => {
            if let owner_auth::Stored::Damaged(reason) = &checked {
                return Err(format!("The owner lock is on but cannot be checked: {reason}"));
            }
            return print_status(checked != owner_auth::Stored::Off);
        }
        PassphraseCommand::Set => {
            if checked != owner_auth::Stored::Off {
                return Err("An owner passphrase is already set. Use `codemux owner passphrase change`.".into());
            }
            let verifier = owner_auth::hash_passphrase(&new_passphrase()?)?;
            (Some(verifier), "✓ The owner lock is on. It takes effect when Codemux starts.")
        }
        PassphraseCommand::Change => {
            owner_auth::offline_matches(&checked, &owner_auth::prompt("Current owner passphrase: ")?)?;
            let verifier = owner_auth::hash_passphrase(&new_passphrase()?)?;
            (Some(verifier), "✓ The owner passphrase was changed.")
        }
        PassphraseCommand::Clear => {
            if checked == owner_auth::Stored::Off {
                println!("The owner lock is already off.");
                return Ok(());
            }
            owner_auth::offline_matches(&checked, &owner_auth::prompt("Current owner passphrase: ")?)?;
            confirm_clear()?;
            (None, "✓ The owner lock is off.")
        }
    };
    let _layout_lock = crate::state::acquire_layout_lock()
        .map_err(|error| format!("Cannot safely change the owner lock: {error}"))?;
    if crate::control::control_server_reachable() || crate::web_remote::connect::managed_service_running()? {
        return Err("Codemux started while this command ran, or its service is starting; nothing was changed. Run it again once it answers.".into());
    }
    owner_auth::offline_replace(&checked, next.as_deref())?;
    println!("{done}");
    Ok(())
}

fn print_status(enabled: bool) -> Result<(), String> {
    if enabled {
        println!("The owner lock is on: separate `codemux` processes ask for the owner passphrase before changes.");
        if let Ok(path) = owner_auth::verifier_path() {
            println!("Its verifier is {}. Forgot the passphrase? Stop Codemux and delete that file.", path.display());
        }
    } else {
        println!("The owner lock is off: `codemux` commands you run have owner access without a passphrase.");
        println!("Run `codemux owner passphrase set` to require one.");
    }
    Ok(())
}
