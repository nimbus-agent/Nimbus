//! Text for the operating system's message dialogs.

/// `body` as `MessageDialogBuilder::message` must get it to show it unchanged. The GTK backend
/// (`rfd` 0.17 `gtk3`) hands the body to `gtk_message_dialog_format_secondary_text` as the FORMAT
/// string, with no arguments: `100%%` would read `100%`, and a `%s` would read memory that is not
/// there. The title goes through a fixed `%s` and needs nothing.
pub(crate) fn literal(body: &str) -> String {
    if cfg!(all(unix, not(target_os = "macos"))) {
        percent_doubled(body)
    } else {
        body.to_string()
    }
}

fn percent_doubled(body: &str) -> String {
    body.replace('%', "%%")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_percent_sign_is_doubled_for_a_format_string() {
        assert_eq!(percent_doubled("100%% of %s, %n"), "100%%%% of %%s, %%n");
        assert_eq!(percent_doubled("nothing here"), "nothing here");
    }

    #[test]
    fn only_the_gtk_dialog_gets_the_doubled_text() {
        let gtk = cfg!(all(unix, not(target_os = "macos")));
        assert_eq!(literal("50%"), if gtk { "50%%" } else { "50%" });
    }

    #[test]
    fn every_message_dialog_takes_its_body_through_literal() {
        for (file, source) in [
            ("approve_proposal.rs", include_str!("approve_proposal.rs")),
            ("first_launch.rs", include_str!("first_launch.rs")),
        ] {
            let bodies = source.matches("        .message(").count();
            let literal = source.matches("        .message(literal(&").count();
            assert_eq!((bodies, literal), (1, 1), "{file}");
        }
    }
}
