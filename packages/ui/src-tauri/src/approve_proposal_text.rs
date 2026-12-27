//! What the approval dialogs say: the gateway's view of a proposal, cut into pages with nothing
//! left out. Pure.

use serde_json::Value;

/// Width of one line before it goes on in the next, in steps of about 7 pixels ([`width`]). The
/// Windows dialog has room for about 490, and ends a wider row that has no space to break at with
/// an ellipsis: its end would be hidden from the owner.
const LINE_WIDTH: usize = 66;
const LINES_PER_PAGE: usize = 28;
/// More than this and nobody reads it in dialogs: the app refuses and names the terminal.
pub(super) const MAX_PAGES: usize = 10;

#[derive(Debug, PartialEq)]
pub(super) struct Proposal {
    action_type: String,
    wave: Option<u64>,
    typed_confirm: bool,
    label: Option<String>,
    from_kit: bool,
    expires_at: u64,
    input_lines: Vec<String>,
}

/// Reads an `approvals.get` reply for `id`. Anything missing refuses: a dialog that leaves out what
/// it could not read would ask the owner to approve something they were not shown.
pub(super) fn read_proposal(view: &Value, id: &str, now_ms: u64) -> Result<Proposal, String> {
    let text = |k: &str| view.get(k).and_then(Value::as_str);
    if text("id") != Some(id) {
        return Err("ERR_APPROVE_BAD_REPLY".into());
    }
    let expires_at = view.get("expiresAt").and_then(Value::as_u64);
    if text("state") != Some("proposed") || expires_at.is_some_and(|at| at <= now_ms) {
        return Err("ERR_APPROVE_NOT_WAITING".into());
    }
    let read = || {
        let input_lines = view
            .get("inputLines")?
            .as_array()?
            .iter()
            .map(|l| l.as_str().map(String::from))
            .collect::<Option<Vec<_>>>()?;
        Some(Proposal {
            action_type: text("actionType")?.to_string(),
            wave: match view.get("wave")? {
                Value::Null => None,
                w => Some(w.as_u64()?),
            },
            typed_confirm: view.get("typedConfirm")?.as_bool()?,
            label: match view.get("label")? {
                Value::Null => None,
                l => Some(l.as_str()?.to_string()),
            },
            from_kit: text("labelSource")? == "kit",
            expires_at: expires_at?,
            input_lines,
        })
    };
    read()
        .filter(|p| !p.input_lines.is_empty())
        .ok_or_else(|| "ERR_APPROVE_BAD_REPLY".to_string())
}

/// The gateway has escaped the agent's text already. A control character left over is shown as `?`
/// (a NUL would stop the Linux dialog from opening).
fn printable(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { '?' } else { c })
        .collect()
}

/// How much of a line `c` takes at most; a character not known here counts as a very wide one.
fn width(c: char) -> usize {
    match c {
        'm' | 'w' | '@' | '%' | 'A'..='Z' => 2,
        ' '..='~' => 1,
        // Latin, Greek, Cyrillic, Hebrew and Arabic letters.
        '\u{a0}'..='\u{24f}'
        | '\u{370}'..='\u{3ff}'
        | '\u{400}'..='\u{45f}'
        | '\u{5d0}'..='\u{5ea}'
        | '\u{620}'..='\u{6d5}' => 2,
        // Chinese, Japanese and Korean, and emoji.
        '\u{3000}'..='\u{30ff}'
        | '\u{3400}'..='\u{9fff}'
        | '\u{ac00}'..='\u{d7a3}'
        | '\u{ff00}'..='\u{ffef}'
        | '\u{1f300}'..='\u{1faff}'
        | '\u{20000}'..='\u{3ffff}' => 3,
        _ => 8,
    }
}

/// A sign that can be as wide as a word (one Arabic ligature block, cuneiform and the other rare
/// scripts past U+FFFF) is written as its code.
fn as_code(c: char) -> Option<String> {
    let wide = matches!(c, '\u{fdf0}'..='\u{fdff}' | '\u{2e3a}' | '\u{2e3b}')
        || (c > '\u{ffff}' && width(c) == 8);
    wide.then(|| format!("{{U+{:04X}}}", u32::from(c)))
}

/// `|` starts a line of the input and `+` carries it on, so a long line cannot pass for two.
fn wrap(line: &str) -> Vec<String> {
    let mut rows = vec![String::from("|")];
    let mut left = LINE_WIDTH;
    let mut put = |c: char| {
        if width(c) > left {
            rows.push("+".into());
            left = LINE_WIDTH;
        }
        if let Some(row) = rows.last_mut() {
            if row.len() == 1 {
                row.push(' ');
            }
            row.push(c);
        }
        left -= width(c);
    };
    for c in printable(line).chars() {
        match as_code(c) {
            Some(code) => code.chars().for_each(&mut put),
            None => put(c),
        }
    }
    rows
}

fn time_left(ms: u64) -> String {
    match ms / 60_000 {
        0 => "in less than a minute".into(),
        m @ 1..60 => format!("in {m} min"),
        m @ 60..1440 => format!("in {} h", m / 60),
        m => format!("in {} days", m / 1440),
    }
}

fn heading(p: &Proposal, now_ms: u64) -> Vec<String> {
    let who = p.label.as_deref().map_or("no name given".into(), printable);
    let source = if p.from_kit {
        "from its setup file"
    } else {
        "the name it gave"
    };
    let kind = p.wave.map_or("your own MCP server's tool".into(), |w| {
        format!("connector write, wave {w}")
    });
    let mut lines = wrap(&format!("Action: {} ({kind})", p.action_type));
    lines.extend(wrap(&format!("Proposed by: {who}")));
    lines.extend(wrap(&format!("NOT verified: {source}.")));
    lines.extend(wrap(&format!(
        "Expires: {}",
        time_left(p.expires_at.saturating_sub(now_ms))
    )));
    // The heading is ours, not the input's: no input marks.
    let mut lines: Vec<String> = lines.iter().map(|l| l[2..].to_string()).collect();
    if p.typed_confirm {
        lines.push("HIGH RISK: the next step asks you to type a confirmation.".into());
    }
    lines.push(String::new());
    lines.push("Everything that will be sent:".into());
    lines
}

/// The dialogs' texts, or `None` when the action is too long to read this way.
pub(super) fn pages(p: &Proposal, now_ms: u64) -> Option<Vec<String>> {
    let mut lines = heading(p, now_ms);
    for l in &p.input_lines {
        let left = (LINES_PER_PAGE * MAX_PAGES).checked_sub(lines.len())?;
        // Looked at before the wrapping, so a very long line is not copied only to be dropped.
        if l.chars().nth(left * LINE_WIDTH).is_some() {
            return None;
        }
        lines.extend(wrap(l));
    }
    if lines.len() > LINES_PER_PAGE * MAX_PAGES {
        return None;
    }
    Some(lines.chunks(LINES_PER_PAGE).map(|c| c.join("\n")).collect())
}
