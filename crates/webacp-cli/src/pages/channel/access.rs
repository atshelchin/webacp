//! Who a channel is, and so what it may do: its app, whether it is
//! trusted with the owner's things, accounts, program keys and managing
//! the computer (`docs/DESIGN.md` §14, §16).

use super::*;

// What a channel is decides what it may do. These are the decisions, apart
// from the channel, so that they can be tested.

/// The origin a channel works as: the page's, or for a program key the
/// origin it was made from. Never a manager's origin for a program key:
/// [`manage_allowed`] does not use it.
pub(super) fn channel_origin(info: &proto::ChannelInfo, program: Option<&Grant>) -> Option<String> {
    info.origin
        .clone()
        .or_else(|| program.map(|g| g.origin.clone()))
}

/// A channel's app: (folder name, origin, name). `paired_name`: the name a
/// program paired by code gave (looked up only for one).
pub(super) fn app_of(
    info: &proto::ChannelInfo,
    program: Option<&Grant>,
    paired_name: impl FnOnce() -> Option<String>,
) -> Option<(String, Option<String>, String)> {
    let origin = channel_origin(info, program);
    let label = match &origin {
        Some(origin) => origin.clone(),
        None => paired_name()?,
    };
    let name = crate::workspace::dir_name(origin.as_deref(), &label)?;
    Some((name, origin, label))
}

/// Whether the page is one this device trusts with the owner's things:
/// paired, or admitted with the owner's permission. Never a program key.
fn trusted_page(info: &proto::ChannelInfo, program: bool, admitted: bool) -> bool {
    if program || info.origin.is_none() {
        return false;
    }
    if info.account.is_some() {
        admitted
    } else {
        info.key.is_some()
    }
}

/// Whether a channel may manage the computer (§16): a management site's
/// page, encrypted end to end, paired or signed in as the owner. A program
/// key never may, whatever origin it was made from.
fn manage_allowed(
    info: &proto::ChannelInfo,
    program: bool,
    admitted: bool,
    e2e: bool,
    managers: &[String],
) -> bool {
    let Some(origin) = &info.origin else {
        return false;
    };
    e2e && trusted_page(info, program, admitted) && managers.iter().any(|o| o == origin)
}

/// Whether a channel may make program keys (`_webacp/account/keys/add`):
/// a trusted page, encrypted end to end. The page's origin.
fn may_add_keys(
    info: &proto::ChannelInfo,
    program: bool,
    admitted: bool,
    e2e: bool,
) -> Result<String, Refusal> {
    if program {
        return Err((
            POLICY_DENIED,
            "A program's key cannot make keys: make them from the web page".into(),
        ));
    }
    let Some(origin) = info.origin.clone() else {
        return Err((
            POLICY_DENIED,
            "Only a web page can make keys for programs".into(),
        ));
    };
    if !e2e {
        return Err((
            POLICY_DENIED,
            "Keys for programs are made only over an end-to-end encrypted connection".into(),
        ));
    }
    if !trusted_page(info, program, admitted) {
        return Err((
            POLICY_DENIED,
            "Only a paired page, or one signed in as the owner, can make keys for programs".into(),
        ));
    }
    Ok(origin)
}

/// Whether `_webacp/account/revoke` with these params may be asked on this
/// channel: a program key may revoke itself, nothing else.
fn may_revoke(program: Option<&Grant>, params: &Value) -> Result<(), Refusal> {
    match program {
        Some(own) if params["key"].as_str() != Some(own.key.as_str()) => Err((
            POLICY_DENIED,
            "A program's key can revoke only itself (`key`: its own)".into(),
        )),
        _ => Ok(()),
    }
}

impl Channel {
    /// End locally even if the relay misses the close. Called on file
    /// changes, on a timer and before handling a page's requests or answers.
    pub(super) fn revalidate(&mut self) -> bool {
        let Err(reason) = self.still_allowed() else {
            return true;
        };
        tracing::info!(channel = self.channel(), "{reason}");
        self.revoked = true;
        self.ended = true;
        let close = proto::Control::Close {
            channel: self.channel(),
            reason: Some(reason),
        };
        let _ = self.out.send(close.frame());
        false
    }

    /// Whether this channel's page may still be here: its pairing, or the
    /// owner's permission for its key, not revoked or ended.
    fn still_allowed(&self) -> Result<(), String> {
        let key = self.info.key.as_deref().unwrap_or_default();
        if let Some(program) = &self.program {
            return crate::device::account::program_still_allowed(&self.cfg.home, program);
        }
        if self.info.account.is_none() {
            let paired = self
                .cfg
                .home
                .pairings()
                .map_err(|_| "cannot verify the pairing")?
                .iter()
                .any(|p| p.key == key && p.origin == self.info.origin);
            return if paired {
                Ok(())
            } else {
                Err("the pairing was revoked".into())
            };
        }
        let Some(admitted) = &self.admitted else {
            return Ok(());
        };
        let now = crate::device::home::now_ms();
        if admitted.expires <= now {
            return Err("this browser's permission expired".into());
        }
        let owner = self.cfg.home.owner().ok().flatten();
        if owner.as_ref().map(|o| &o.owner) != Some(&admitted.owner) {
            return Err("this computer no longer belongs to that account".into());
        }
        let grants = self.cfg.home.grants().unwrap_or_default();
        if self.cfg.home.checked_revocations()?.refuses(admitted, now)
            || !grants
                .iter()
                .any(|g| g.key == key && g.still_matches(admitted, now))
        {
            return Err("this browser's permission was revoked".into());
        }
        Ok(())
    }

    /// `_webacp/account*` (§14.4): the owner's account on this device, and
    /// the browsers and program keys it let in. Only for a page this device
    /// trusts: paired, or admitted as the owner; a program key may list them
    /// and revoke itself.
    pub(super) async fn account_method(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Result<Value, Refusal> {
        use crate::device::account;
        let home = &self.cfg.home;
        let owner = home.owner().map_err(|e| (POLICY_DENIED, e.to_string()))?;
        let Some(owner) = owner else {
            return match method {
                "_webacp/account" => Ok(json!({ "owner": null, "grants": [] })),
                _ => Err((
                    POLICY_DENIED,
                    "This computer is not signed in to an account".into(),
                )),
            };
        };
        let changed = match method {
            "_webacp/account" => false,
            "_webacp/account/keys/add" => return self.add_program_key(params).await,
            "_webacp/account/revoke" => {
                may_revoke(self.program.as_ref(), params)?;
                let gone = if let Some(key) = params["key"].as_str() {
                    if !webacp_proto::auth::valid_key(key) {
                        return Err((INVALID_PARAMS, "`key` is not a browser key".into()));
                    }
                    account::revoke_key(home, key).map_err(|e| (POLICY_DENIED, e.to_string()))?
                } else if let Some(before) = params["before"].as_u64() {
                    account::revoke_before(home, before)
                        .map_err(|e| (POLICY_DENIED, e.to_string()))?
                } else {
                    return Err((
                        INVALID_PARAMS,
                        "Say which `key` to revoke, or `before` when (Unix ms)".into(),
                    ));
                };
                self.unregister_programs(gone);
                true
            }
            _ => return Err((METHOD_NOT_FOUND, format!("Unknown method {method}"))),
        };
        if changed {
            let _ = self.cfg.revoked.send(());
        }
        let now = crate::device::home::now_ms();
        let grants: Vec<Value> = home
            .grants()
            .unwrap_or_default()
            .into_iter()
            .filter(|g| g.expires > now)
            .map(|g| {
                let mut entry = json!({
                    "key": g.key, "origin": g.origin, "label": g.label, "issued": g.issued, "expires": g.expires,
                    "firstUsed": g.first_used, "lastUsed": g.last_used,
                    "this": self.info.key.as_deref() == Some(g.key.as_str()),
                    "kind": g.kind,
                });
                if g.kind == account::Kind::Program {
                    entry["name"] = json!(g.name);
                }
                entry
            })
            .collect();
        Ok(
            json!({ "owner": owner.owner, "since": owner.since, "grants": grants, "revokedBefore": home.revoked().unwrap_or_default().before }),
        )
    }

    /// `_webacp/account/keys/add {name, grant}` → `{key, name, origin,
    /// issued, expires}` (§2.10): a key for a program of the owner's, made
    /// from this page with a fresh wallet signature.
    pub(super) async fn add_program_key(&mut self, params: &Value) -> Result<Value, Refusal> {
        let origin = may_add_keys(
            &self.info,
            self.program.is_some(),
            self.admitted.is_some(),
            self.e2e.is_some(),
        )?;
        let name = params["name"]
            .as_str()
            .ok_or((INVALID_PARAMS, "`name` is required".to_string()))?;
        let length = crate::device::account::clean_label(name).chars().count();
        if length == 0 || length > crate::device::account::MAX_PROGRAM_NAME {
            return Err((
                INVALID_PARAMS,
                format!(
                    "Give the key a name of 1 to {} characters",
                    crate::device::account::MAX_PROGRAM_NAME
                ),
            ));
        }
        let grant = params.get("grant").filter(|g| g.is_object()).ok_or((
            INVALID_PARAMS,
            "`grant: {message, signature}` is required".to_string(),
        ))?;
        let registry = crate::device::pairing::Registry {
            relay: &self.cfg.relay,
            identity: &self.cfg.identity,
            device_name: &self.cfg.name,
        };
        let made = crate::device::account::add_program_key(
            &self.cfg.home,
            &self.cfg.sub3,
            &self.cfg.device,
            &origin,
            name,
            grant,
            &registry,
        )
        .await
        .map_err(|reason| (POLICY_DENIED, reason))?;
        tracing::info!(channel = self.channel(), origin = %made.origin, name = %made.name, "made a key for programs");
        crate::device::status::notify_desktop(
            "webacp",
            &format!(
                "{} made a key for programs: {}. Revoke: webacp revoke {}",
                made.origin,
                crate::device::account::clean_label(&made.name),
                &made.key[..8]
            ),
        );
        Ok(json!({
            "key": made.key, "name": made.name, "origin": made.origin,
            "issued": made.issued, "expires": made.expires,
        }))
    }

    /// Remove the program keys among `gone` from the relay too, in the
    /// background: this device refuses them already.
    pub(super) fn unregister_programs(&self, gone: Vec<Grant>) {
        let keys: Vec<String> = gone
            .into_iter()
            .filter(|g| g.kind == crate::device::account::Kind::Program)
            .map(|g| g.key)
            .collect();
        if keys.is_empty() {
            return;
        }
        let cfg = self.cfg.clone();
        tokio::spawn(async move {
            use crate::device::account::Registry as _;
            let registry = crate::device::pairing::Registry {
                relay: &cfg.relay,
                identity: &cfg.identity,
                device_name: &cfg.name,
            };
            for key in keys {
                if let Err(e) = registry.unregister(&key).await {
                    tracing::warn!(
                        "could not remove a revoked program key from the relay (this computer refuses it anyway): {e:#}"
                    );
                }
            }
        });
    }

    /// `_webacp/manage/terminal/*` (§16.6): open, input, resize, close.
    pub(super) fn terminal(
        &mut self,
        action: &str,
        origin: &str,
        params: &Value,
    ) -> Result<Value, Refusal> {
        let dim = |name: &str, default: u16| {
            params[name]
                .as_u64()
                .map_or(default, |v| v.min(u16::MAX as u64) as u16)
        };
        if action == "open" {
            if self.terms.len() >= crate::admin::terminal::MAX_PER_PAGE {
                return Err((
                    POLICY_DENIED,
                    format!(
                        "At most {} terminals at once",
                        crate::admin::terminal::MAX_PER_PAGE
                    ),
                ));
            }
            self.next_term += 1;
            let id = format!("t{}", self.next_term);
            let term = crate::admin::terminal::open(
                &self.cfg,
                &id,
                dim("cols", 100),
                dim("rows", 30),
                self.push_tx.clone(),
            )
            .map_err(|e| (POLICY_DENIED, format!("{e:#}")))?;
            self.terms.insert(id.clone(), term);
            crate::admin::manage::record(
                &self.cfg,
                origin,
                "opened a terminal",
                "on this computer",
            );
            return Ok(json!({ "term": id }));
        }
        let id = params["term"].as_str().unwrap_or_default().to_string();
        let term = self
            .terms
            .get_mut(&id)
            .ok_or((INVALID_PARAMS, "No such terminal".to_string()))?;
        match action {
            "input" => {
                let data = params["data"]
                    .as_str()
                    .ok_or((INVALID_PARAMS, "`data` is required".to_string()))?;
                term.input(data)
                    .map_err(|e| (POLICY_DENIED, e.to_string()))?;
            }
            "resize" => term
                .resize(dim("cols", 100), dim("rows", 30))
                .map_err(|e| (POLICY_DENIED, e.to_string()))?,
            "close" => {
                self.terms.remove(&id);
                crate::admin::manage::record(
                    &self.cfg,
                    origin,
                    "closed a terminal",
                    "on this computer",
                );
            }
            _ => {
                return Err((
                    METHOD_NOT_FOUND,
                    format!("Unknown method _webacp/manage/terminal/{action}"),
                ));
            }
        }
        Ok(json!({}))
    }

    /// Whether this page may manage the computer (§16): a management site,
    /// encrypted end to end, paired or signed in as the owner; never a
    /// program key.
    pub(super) fn may_manage(&self) -> bool {
        manage_allowed(
            &self.info,
            self.program.is_some(),
            self.admitted.is_some(),
            self.e2e.is_some(),
            &crate::admin::manage::manager_origins(&self.cfg),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(origin: Option<&str>, account: Option<&str>) -> proto::ChannelInfo {
        proto::ChannelInfo {
            channel: 1,
            origin: origin.map(str::to_owned),
            key: Some("K".repeat(43)),
            account: account.map(str::to_owned),
        }
    }

    fn program_key(origin: &str) -> Grant {
        Grant {
            key: "K".repeat(43),
            origin: origin.into(),
            owner: "0xab".into(),
            issued: 1,
            expires: u64::MAX,
            label: String::new(),
            kind: crate::device::account::Kind::Program,
            name: "nightly build".into(),
            first_used: 0,
            last_used: 0,
        }
    }

    #[test]
    fn a_program_key_is_the_app_of_its_origin() {
        let origin = "https://notes.example.com";
        let page = app_of(&info(Some(origin), None), None, || unreachable!());
        let program = program_key(origin);
        let as_program = app_of(&info(None, None), Some(&program), || unreachable!());
        // The same folder, origin and name as the page of that origin.
        assert_eq!(as_program, page);
        assert_eq!(
            as_program,
            Some((
                "notes.example.com".into(),
                Some(origin.into()),
                origin.into()
            ))
        );
        // A program paired by code, as before: its own folder, by its name.
        assert_eq!(
            app_of(&info(None, None), None, || Some("billing".into())),
            Some(("program-billing".into(), None, "billing".into()))
        );
    }

    #[test]
    fn a_program_key_never_manages() {
        let managers = vec!["https://webacp.dev".to_string()];
        // Made from the management site itself (the grant's origin is
        // https://webacp.dev), encrypted: still no. The channel's origin is
        // the relay's `Origin`, none for a program key.
        assert!(!manage_allowed(
            &info(None, None),
            true,
            false,
            true,
            &managers
        ));
        // Even if the relay claimed the management site's origin for it.
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), None),
            true,
            false,
            true,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), Some("0xab")),
            true,
            true,
            true,
            &managers
        ));
        // The management site's own page, paired or admitted, encrypted: yes, as before.
        assert!(manage_allowed(
            &info(Some("https://webacp.dev"), None),
            false,
            false,
            true,
            &managers
        ));
        assert!(manage_allowed(
            &info(Some("https://webacp.dev"), Some("0xab")),
            false,
            true,
            true,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), Some("0xab")),
            false,
            false,
            true,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), None),
            false,
            false,
            false,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://other.example"), None),
            false,
            false,
            true,
            &managers
        ));
        // A program paired by code, as before: no.
        assert!(!manage_allowed(
            &info(None, None),
            false,
            false,
            true,
            &managers
        ));
    }

    #[test]
    fn who_may_make_program_keys() {
        let origin = "https://app.example";
        // A paired page, or one admitted as the owner, encrypted.
        assert_eq!(
            may_add_keys(&info(Some(origin), None), false, false, true).unwrap(),
            origin
        );
        assert_eq!(
            may_add_keys(&info(Some(origin), Some("0xab")), false, true, true).unwrap(),
            origin
        );
        // Not a program key, whatever it claims; not a program paired by code.
        assert!(may_add_keys(&info(None, None), true, false, true).is_err());
        assert!(may_add_keys(&info(Some(origin), None), true, false, true).is_err());
        assert!(may_add_keys(&info(None, None), false, false, true).is_err());
        // Not in plaintext; not an account's page before the owner's permission.
        assert!(may_add_keys(&info(Some(origin), None), false, false, false).is_err());
        assert!(may_add_keys(&info(Some(origin), Some("0xab")), false, false, true).is_err());
    }

    #[test]
    fn a_program_key_revokes_only_itself() {
        let own = program_key("https://app.example");
        assert!(may_revoke(Some(&own), &json!({ "key": own.key })).is_ok());
        assert!(may_revoke(Some(&own), &json!({ "key": "B".repeat(43) })).is_err());
        assert!(may_revoke(Some(&own), &json!({ "before": 5 })).is_err());
        // Pages: as before.
        assert!(may_revoke(None, &json!({ "key": "B".repeat(43) })).is_ok());
        assert!(may_revoke(None, &json!({ "before": 5 })).is_ok());
    }
}
