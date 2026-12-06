//! Native window presentation, separate from the app/core lifetime (#790).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Presentation {
    Console,
    Minimized,
    Tray,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Show,
    Regular,
    Unminimize,
    Minimize,
    Focus,
    Hide,
    Accessory,
}

pub(crate) fn apply<E>(
    presentation: Presentation,
    mut perform: impl FnMut(Action) -> Result<(), E>,
) -> Result<(), E> {
    let actions: &[Action] = match presentation {
        Presentation::Console => &[
            Action::Show,
            Action::Regular,
            Action::Unminimize,
            Action::Focus,
        ],
        Presentation::Minimized => &[Action::Regular, Action::Minimize],
        Presentation::Tray => &[Action::Hide, Action::Accessory],
    };
    for &action in actions {
        perform(action)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{apply, Action, Presentation};

    #[test]
    fn opening_or_reopening_restores_normal_app_presence() {
        // #790/AC-1: the window is shown before promotion, then restored and focused.
        let mut actions = Vec::new();
        apply::<()>(Presentation::Console, |action| {
            actions.push(action);
            Ok(())
        })
        .unwrap();
        assert_eq!(
            actions,
            [
                Action::Show,
                Action::Regular,
                Action::Unminimize,
                Action::Focus
            ]
        );
    }

    #[test]
    fn close_hides_to_tray_and_reopen_promotes_again() {
        // #790/AC-2: closing changes presentation, never app/core lifetime.
        let mut actions = Vec::new();
        for presentation in [Presentation::Tray, Presentation::Console] {
            apply::<()>(presentation, |action| {
                actions.push(action);
                Ok(())
            })
            .unwrap();
        }
        assert_eq!(
            actions,
            [
                Action::Hide,
                Action::Accessory,
                Action::Show,
                Action::Regular,
                Action::Unminimize,
                Action::Focus
            ]
        );
    }

    #[test]
    fn reconnecting_a_minimized_window_keeps_presence_without_focusing_it() {
        // #790/AC-3: recreation must retain a minimized console in the app switcher.
        let mut actions = Vec::new();
        apply::<()>(Presentation::Minimized, |action| {
            actions.push(action);
            Ok(())
        })
        .unwrap();
        assert_eq!(actions, [Action::Regular, Action::Minimize]);
    }

    #[test]
    fn failed_show_does_not_publish_a_window_in_the_dock() {
        // #790/AC-4: failed native actions stop the transition.
        let mut actions = Vec::new();
        let result = apply(Presentation::Console, |action| {
            actions.push(action);
            Err("show failed")
        });
        assert_eq!(result, Err("show failed"));
        assert_eq!(actions, [Action::Show]);
    }

    #[test]
    fn failed_hide_keeps_the_open_window_in_the_dock() {
        let mut actions = Vec::new();
        let result = apply(Presentation::Tray, |action| {
            actions.push(action);
            Err("hide failed")
        });
        assert_eq!(result, Err("hide failed"));
        assert_eq!(actions, [Action::Hide]);
    }
}
