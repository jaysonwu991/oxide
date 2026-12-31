use crate::config::Reasoning;
use crate::tools::DiffPreview;
use crate::tui::app::{
    App, Authorization, ChatItem, ConnectState, ConnectStep, ListRow, MarketplacePane, Selection,
    SubagentState, Tone, UsageField,
};
use crate::tui::rows::{Join, RowLink, Rows};
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{
    Block, BorderType, Borders, Clear, List, ListItem, ListState, Padding, Paragraph, Wrap,
};
use ratatui::Frame;

const MIN_INPUT_ROWS: usize = 1;
const MAX_INPUT_ROWS: usize = 12;
/// Pending attachments the composer names before folding the rest into a
/// count, so a long paste cannot push the message box off the screen.
const MAX_ATTACHMENT_ROWS: usize = 4;
/// Blank rows kept above the conversation so the first line (banner or chat)
/// is not flush with the terminal's top edge.
const MESSAGE_TOP_PAD: u16 = 1;
/// The one-row affordance shown when the reader has scrolled away from the
/// newest output; clicking it (or pressing End) returns to the bottom. The row's
/// own padding is drawn here so the label fills the rectangle it is centered in.
fn jump_to_end_label(app: &App) -> String {
    format!(" {} ", app.t("tui.jumpLatest"))
}
const MAX_MODEL_ROWS: usize = 10;
const MAX_SESSION_ROWS: usize = 12;
const MAX_SUGGESTION_ROWS: usize = 8;
/// Description columns kept next to a command name so a long name never eats
/// the whole suggestion line.
const MIN_SUGGESTION_DESCRIPTION: usize = 12;

const FILE_TOOLS: [&str; 3] = ["read", "write", "edit"];

// Crossterm maps unsuffixed ANSI colors to dark variants, so accents use the
// light variants to remain readable on common dark terminal backgrounds.

/// Block-letter wordmark shown on the welcome screen.
const BANNER: [&str; 6] = [
    " ██████╗  ██╗  ██╗ ██╗ ██████╗  ███████╗",
    "██╔═══██╗ ╚██╗██╔╝ ██║ ██╔══██╗ ██╔════╝",
    "██║   ██║  ╚███╔╝  ██║ ██║  ██║ █████╗  ",
    "██║   ██║  ██╔██╗  ██║ ██║  ██║ ██╔══╝  ",
    "╚██████╔╝ ██╔╝ ██╗ ██║ ██████╔╝ ███████╗",
    " ╚═════╝  ╚═╝  ╚═╝ ╚═╝ ╚═════╝  ╚══════╝",
];

fn is_file_tool(name: &str) -> bool {
    FILE_TOOLS.contains(&name)
}

/// A rounded panel with a colored border, title and one-cell horizontal inset,
/// shared by popup surfaces. An empty title leaves the top border unbroken.
fn panel(title: &str, color: Color) -> Block<'static> {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .padding(Padding::horizontal(1))
        .border_style(Style::default().fg(color));
    if title.is_empty() {
        block
    } else {
        block.title(Span::styled(
            format!(" {title} "),
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        ))
    }
}

pub fn draw(frame: &mut Frame, app: &mut App) {
    let areas = main_areas(frame.area(), app);

    draw_messages(frame, app, areas[0]);
    draw_pending(frame, app, areas[1]);
    draw_input(frame, app, areas[2]);
    draw_footer(frame, app, areas[3]);
    if let Some(area) = areas.get(4) {
        draw_usage_bar(frame, app, *area);
    }

    if app.connect.is_some() {
        draw_connect(frame, app);
    } else if app.trust.is_some() {
        draw_trust(frame, app);
    } else if app.models.is_some() {
        draw_models(frame, app);
    } else if app.sessions.is_some() {
        draw_sessions(frame, app);
    } else if app.marketplaces.is_some() {
        draw_marketplaces(frame, app);
    } else if app.usage_modal.is_some() {
        draw_usage(frame, app);
    } else if !app.suggestions.is_empty() {
        draw_suggestions(frame, app, areas[0]);
    }
}

/// Messages, the queued-message list, the composer, the footer, and - when the
/// Portkey spend bar is enabled - one full-width row for it at the bottom of
/// the screen.
fn main_areas(area: Rect, app: &App) -> Vec<Rect> {
    let pending_rows = pending_message_rows(app) as u16;
    let input_rows = composer_content_rows(app, area.width as usize) as u16;
    let mut constraints = vec![
        Constraint::Min(3),
        // The queued steering/follow-up list above the composer, like Pi's
        // pending messages above the editor.
        Constraint::Length(pending_rows),
        // One gap row above the composer, the top and bottom rules, then
        // the wrapped input rows.
        Constraint::Length(input_rows + 3),
        Constraint::Length(if app.extension_statuses.is_empty() {
            2
        } else {
            3
        }),
    ];
    if app.usage.is_some() {
        constraints.push(Constraint::Length(1));
    }
    Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(area)
        .to_vec()
}

fn draw_trust(frame: &mut Frame, app: &App) {
    let Some(state) = &app.trust else {
        return;
    };
    let area = centered_rect(74, 46, frame.area());
    frame.render_widget(Clear, area);

    let mut lines = vec![Line::from(Span::styled(
        app.tf("tui.trustProject", &[("path", &state.dir)]),
        Style::default()
            .fg(app.theme.tool)
            .add_modifier(Modifier::BOLD),
    ))];
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        app.t("ui.trustLoadsProjectResourcesThatMayChangeTheAgentOrExecute"),
        Style::default().fg(app.theme.info),
    )));
    lines.push(Line::from(Span::styled(
        app.t("ui.codeTheDecisionIsSharedAcrossAllFrontEnds"),
        Style::default().fg(app.theme.info),
    )));
    lines.push(Line::from(""));
    for resource in &state.resources {
        lines.push(Line::from(Span::styled(
            format!("   • {resource}"),
            Style::default().fg(app.theme.assistant),
        )));
    }
    lines.push(Line::from(""));
    let options = [app.t("dialog.trust.allow"), app.t("ui.doNotTrustProject")];
    for (index, label) in options.iter().enumerate() {
        let selected = state.selected == index;
        let style = if selected {
            Style::default()
                .fg(app.theme.accent)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(app.theme.assistant)
        };
        lines.push(Line::from(Span::styled(
            format!(" {} {label}", if selected { "›" } else { " " }),
            style,
        )));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        app.t("ui.chooseEnterConfirmEscDeclineForThisSession"),
        Style::default().fg(app.theme.info),
    )));

    frame.render_widget(
        Paragraph::new(lines).block(panel(app.t("ui.projectTrust"), app.theme.tool)),
        area,
    );
}

fn centered_rect(percent_x: u16, percent_y: u16, area: Rect) -> Rect {
    let vertical = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - percent_y) / 2),
            Constraint::Percentage(percent_y),
            Constraint::Percentage((100 - percent_y) / 2),
        ])
        .split(area);
    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - percent_x) / 2),
            Constraint::Percentage(percent_x),
            Constraint::Percentage((100 - percent_x) / 2),
        ])
        .split(vertical[1])[1]
}

fn draw_connect(frame: &mut Frame, app: &App) {
    let Some(state) = &app.connect else {
        return;
    };
    let area = centered_rect(72, 54, frame.area());
    frame.render_widget(Clear, area);

    let (prompt, value) = match &state.step {
        ConnectStep::Provider => (
            app.t("ui.chooseAProviderOrTypeACustomProviderName"),
            state.input.clone(),
        ),
        ConnectStep::Browser { .. } => (
            app.t("ui.approveTheLoginInYourBrowser"),
            state.input.clone(),
        ),
        ConnectStep::Key { provider } => (
            crate::auth::provider_option(provider)
                .map(|option| option.key_url)
                .unwrap_or(app.t("ui.pasteTheAPIKeyForThisProvider")),
            "*".repeat(state.input.chars().count()),
        ),
        ConnectStep::Options { .. } => (
            app.t("ui.optionalSettingsBlankKeepsTheProviderDefault"),
            state.input.clone(),
        ),
    };
    let title = match &state.step {
        ConnectStep::Provider => "connect",
        ConnectStep::Browser { provider }
        | ConnectStep::Key { provider }
        | ConnectStep::Options { provider } => provider.as_str(),
    };
    let connected = match &state.step {
        ConnectStep::Key { provider } => state.is_connected(provider),
        _ => false,
    };

    // Build the panel up front so the input can be truncated to one line and
    // the cursor placed at its end without wrapping off the panel.
    let block = panel(title, app.theme.accent);
    let inner = block.inner(area);
    let shown = truncate(&value, inner.width.saturating_sub(2) as usize);

    let mut lines = vec![Line::from(Span::styled(
        prompt,
        Style::default().fg(app.theme.info),
    ))];
    let mut cursor: Option<(usize, u16)> = None;
    // A list longer than the panel is shown as the window around the chosen
    // row, with the range it shows named in the hint.
    let mut shown_range: Option<(usize, usize, usize)> = None;
    match &state.step {
        ConnectStep::Provider => {
            lines.push(Line::from(""));
            let providers = crate::auth::known_providers();
            let error_lines = if state.error.is_some() { 2 } else { 0 };
            let room = (inner.height as usize).saturating_sub(2 + error_lines + 3);
            let visible = room.clamp(1, providers.len().max(1));
            let start = if providers.len() > visible {
                state
                    .selected
                    .saturating_sub(visible - 1)
                    .min(providers.len() - visible)
            } else {
                0
            };
            let end = (start + visible).min(providers.len());
            for (index, option) in providers.iter().enumerate().take(end).skip(start) {
                let selected = state.input.is_empty() && state.selected == index;
                let marker = if selected { "›" } else { " " };
                let style = if selected {
                    Style::default()
                        .fg(app.theme.accent)
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(app.theme.assistant)
                };
                let mut spans = vec![
                    Span::styled(format!(" {marker} {:<10}", option.label), style),
                    Span::styled(option.description, Style::default().fg(app.theme.info)),
                ];
                if state.is_connected(option.name) {
                    spans.push(Span::styled(
                        app.t("tui.connectedMark"),
                        Style::default().fg(app.theme.success),
                    ));
                }
                lines.push(Line::from(spans));
            }
            if start > 0 || end < providers.len() {
                shown_range = Some((start, end, providers.len()));
            }
            lines.push(Line::from(""));
            if let Some(error) = &state.error {
                lines.push(Line::from(Span::styled(
                    app.tf("tui.error", &[("error", error)]),
                    Style::default().fg(app.theme.error),
                )));
                lines.push(Line::from(""));
            }
            let input_line = lines.len();
            lines.push(Line::from(vec![
                Span::styled("> ", Style::default().fg(app.theme.accent)),
                Span::styled(shown.clone(), Style::default().fg(app.theme.assistant)),
            ]));
            cursor = Some((input_line, 2 + shown.chars().count() as u16));
        }
        ConnectStep::Browser { .. } => {
            lines.push(Line::from(""));
            match &state.authorization {
                Some(Authorization { url, code }) => {
                    lines.push(Line::from(vec![
                        Span::styled(app.t("tui.openLabel"), Style::default().fg(app.theme.info)),
                        Span::styled(url.clone(), Style::default().fg(app.theme.accent)),
                    ]));
                    lines.push(Line::from(vec![
                        Span::styled(app.t("ui.code"), Style::default().fg(app.theme.info)),
                        Span::styled(
                            code.clone(),
                            Style::default()
                                .fg(app.theme.assistant)
                                .add_modifier(Modifier::BOLD),
                        ),
                    ]));
                    lines.push(Line::from(Span::styled(
                        app.t("ui.theCodeIsAlsoInYourClipboard"),
                        Style::default().fg(app.theme.info),
                    )));
                }
                None => lines.push(Line::from(Span::styled(
                    app.t("ui.askingGitHubForACode"),
                    Style::default().fg(app.theme.info),
                ))),
            }
            lines.push(Line::from(""));
            if let Some(error) = &state.error {
                lines.push(Line::from(Span::styled(
                    app.tf("tui.error", &[("error", error)]),
                    Style::default().fg(app.theme.error),
                )));
                lines.push(Line::from(""));
            }
        }
        ConnectStep::Key { .. } => {
            lines.push(Line::from(""));
            if connected {
                lines.push(Line::from(Span::styled(
                    app.t("ui.thisProviderIsConnectedEnterReusesTheStoredKey"),
                    Style::default().fg(app.theme.success),
                )));
                lines.push(Line::from(""));
            }
            if let Some(error) = &state.error {
                lines.push(Line::from(Span::styled(
                    app.tf("tui.error", &[("error", error)]),
                    Style::default().fg(app.theme.error),
                )));
                lines.push(Line::from(""));
            }
            let input_line = lines.len();
            lines.push(Line::from(vec![
                Span::styled("> ", Style::default().fg(app.theme.accent)),
                Span::styled(shown.clone(), Style::default().fg(app.theme.assistant)),
            ]));
            cursor = Some((input_line, 2 + shown.chars().count() as u16));
        }
        ConnectStep::Options { provider } => {
            lines.push(Line::from(""));
            let fields = ConnectState::option_fields(provider);
            let label_width = fields
                .iter()
                .map(|field| text_width(field.label(app.lang)))
                .max()
                .unwrap_or(0)
                .max(14);
            let prefix_width = 3 + label_width;
            let value_width = (inner.width as usize).saturating_sub(prefix_width + 1);
            for field in fields {
                let focused = field == state.focus;
                let marker = if focused { "›" } else { " " };
                let style = if focused {
                    Style::default()
                        .fg(app.theme.accent)
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(app.theme.assistant)
                };
                let row_value = if focused {
                    state.input.clone()
                } else {
                    state.value_for(field)
                };
                let display = if row_value.is_empty() {
                    "—".to_string()
                } else {
                    form_value(&row_value, value_width)
                };
                lines.push(Line::from(vec![
                    Span::styled(
                        form_label(marker, field.label(app.lang), label_width),
                        style,
                    ),
                    Span::styled(display, Style::default().fg(app.theme.info)),
                ]));
                if focused {
                    let column = prefix_width + text_width(&form_value(&state.input, value_width));
                    cursor = Some((lines.len() - 1, column as u16));
                }
            }
            lines.push(Line::from(""));
            if let Some(error) = &state.error {
                lines.push(Line::from(Span::styled(
                    app.tf("tui.error", &[("error", error)]),
                    Style::default().fg(app.theme.error),
                )));
                lines.push(Line::from(""));
            }
        }
    }
    let hint = match (state.step.clone(), connected) {
        (ConnectStep::Provider, _) => app.t("ui.chooseEnterContinueEscCancel").to_string(),
        (ConnectStep::Browser { .. }, _) => app.t("ui.waitingForTheApprovalEscCancel").to_string(),
        (ConnectStep::Key { .. }, true) => app
            .t("ui.enterUseStoredKeyTypeToReplaceItBackspaceBackEscCancel")
            .to_string(),
        (ConnectStep::Key { .. }, false) => {
            app.t("ui.enterConnectBackspaceBackEscCancel").to_string()
        }
        (ConnectStep::Options { .. }, _) => app
            .t("ui.fieldEnterNextSaveBackspaceBackEscCancel")
            .to_string(),
    };
    let hint = match shown_range {
        Some((start, end, total)) => format!("{hint} · {}-{} of {total} shown", start + 1, end),
        None => hint,
    };
    lines.push(Line::from(Span::styled(
        hint,
        Style::default().fg(app.theme.info),
    )));

    frame.render_widget(
        Paragraph::new(lines)
            .block(block)
            .wrap(Wrap { trim: false }),
        area,
    );
    if let Some((line, column)) = cursor {
        if inner.width > 0 && inner.height > line as u16 {
            frame.set_cursor_position((
                (inner.x + column).min(inner.x + inner.width.saturating_sub(1)),
                inner.y + line as u16,
            ));
        }
    }
}

/// The `/spend` settings dialog: a labeled form over the Portkey spend-bar
/// settings. The selected row is edited in place and the terminal cursor is
/// placed at the end of its value, including the masked API key.
fn draw_usage(frame: &mut Frame, app: &App) {
    let Some(state) = &app.usage_modal else {
        return;
    };
    let area = centered_rect(72, 56, frame.area());
    frame.render_widget(Clear, area);

    let block = panel(app.t("ui.portkeyUsage"), app.theme.accent);
    let inner = block.inner(area);
    let label_width = UsageField::ALL
        .iter()
        .map(|field| text_width(field.label(app.lang)))
        .max()
        .unwrap_or(0)
        .max(10);
    let prefix_width = 3 + label_width;
    let value_width = (inner.width as usize).saturating_sub(prefix_width + 1);

    let mut lines = vec![
        Line::from(Span::styled(
            app.t("ui.portkeySpendBar"),
            Style::default().fg(app.theme.info),
        )),
        Line::from(""),
    ];
    for (index, field) in UsageField::ALL.iter().enumerate() {
        let selected = index == state.selected;
        let marker = if selected { "›" } else { " " };
        let style = if selected {
            Style::default()
                .fg(app.theme.accent)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(app.theme.assistant)
        };
        let value = if selected && state.editing {
            usage_edit_value(&state.input, *field)
        } else {
            usage_display(&state.settings, *field)
        };
        let value_style = if selected {
            Style::default().fg(app.theme.assistant)
        } else {
            Style::default().fg(app.theme.info)
        };
        lines.push(Line::from(vec![
            Span::styled(
                form_label(marker, field.label(app.lang), label_width),
                style,
            ),
            Span::styled(form_value(&value, value_width), value_style),
        ]));
    }
    lines.push(Line::from(""));
    if let Some(error) = &state.error {
        lines.push(Line::from(Span::styled(
            app.tf("tui.error", &[("error", error)]),
            Style::default().fg(app.theme.error),
        )));
        lines.push(Line::from(""));
    }
    let hint = if state.editing {
        if state.field() == UsageField::ApiKey {
            app.t("ui.enterApplyEscCancelEmptyUsesTheProviderKey")
        } else {
            app.t("ui.enterApplyEscCancel")
        }
    } else if state.field().is_toggle() {
        app.t("ui.moveEnterToggleEscSaveClose")
    } else {
        app.t("ui.moveEnterEditEscSaveClose")
    };
    lines.push(Line::from(Span::styled(
        hint,
        Style::default().fg(app.theme.info),
    )));

    frame.render_widget(
        Paragraph::new(lines)
            .block(block)
            .wrap(Wrap { trim: false }),
        area,
    );
    if state.editing && inner.width > 0 {
        let value = form_value(&usage_edit_value(&state.input, state.field()), value_width);
        let column = (prefix_width + text_width(&value)) as u16;
        frame.set_cursor_position((
            (inner.x + column).min(inner.x + inner.width.saturating_sub(1)),
            inner.y + 2 + state.selected as u16,
        ));
    }
}

fn form_value(value: &str, width: usize) -> String {
    if text_width(value) <= width {
        return value.to_string();
    }
    if width == 0 {
        return String::new();
    }
    format!("{}…", take_width(value, width - 1))
}

fn form_label(marker: &str, label: &str, width: usize) -> String {
    format!(
        " {marker} {label}{}",
        " ".repeat(width.saturating_sub(text_width(label)))
    )
}

/// The value an editing row shows: the API key is masked like a password.
fn usage_edit_value(input: &str, field: UsageField) -> String {
    match field {
        UsageField::ApiKey => "*".repeat(input.chars().count()),
        _ => input.to_string(),
    }
}

/// The current value shown for a usage row when it is not being edited.
fn usage_display(settings: &crate::portkey_usage::UsageSettings, field: UsageField) -> String {
    match field {
        UsageField::Enabled => if settings.enabled { "on" } else { "off" }.to_string(),
        UsageField::User => {
            if settings.user.trim().is_empty() {
                "(unset — firstname.lastname)".to_string()
            } else {
                settings.user.clone()
            }
        }
        UsageField::Metadata => settings.metadata_key.clone(),
        UsageField::Budget => settings
            .budget
            .map(|budget| settings.currency.format(budget))
            .unwrap_or_else(|| "none".to_string()),
        UsageField::Currency => settings.currency.name().to_string(),
        UsageField::ApiKey => {
            if settings.api_key.trim().is_empty() {
                "(provider key)".to_string()
            } else {
                super::mask(&settings.api_key)
            }
        }
        UsageField::Endpoint => settings.base_url.clone(),
    }
}

/// Pi-style model picker: a provider hint, a search input, the model list with
/// current/default markers, the selected model's name, and key hints.
fn draw_models(frame: &mut Frame, app: &App) {
    const POST_LIST_ROWS: usize = 7;

    let Some(state) = &app.models else {
        return;
    };
    let area = centered_rect(82, 84, frame.area());
    frame.render_widget(Clear, area);

    let block = panel("", app.theme.accent);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.height == 0 || inner.width == 0 {
        return;
    }

    let accent = Style::default().fg(app.theme.accent);
    let dim = Style::default().fg(app.theme.dim);
    let error = Style::default().fg(app.theme.error);
    let mut lines: Vec<Line> = vec![
        Line::from(""),
        Line::from(Span::styled(
            app.t("ui.modelsFromEveryLoggedInProviderUseConnectToAddMore"),
            Style::default().fg(app.theme.tool),
        )),
        Line::from(""),
        Line::from(vec![
            Span::styled("> ", accent),
            Span::raw(state.filter.clone()),
        ]),
        Line::from(""),
    ];

    let cursor_x = inner.x + 2 + state.filter.chars().count() as u16;
    frame.set_cursor_position((
        cursor_x.min(inner.x + inner.width.saturating_sub(1)),
        inner.y + 3,
    ));

    let models = state.filtered();
    let selected = state.selected.min(models.len().saturating_sub(1));
    let capacity = (inner.height as usize)
        .saturating_sub(lines.len() + POST_LIST_ROWS)
        .max(1);

    if let Some(message) = &state.error {
        lines.push(Line::from(Span::styled(format!("  {message}"), error)));
    } else if !state.loading && models.is_empty() {
        lines.push(Line::from(Span::styled(app.t("ui.noMatchingModels"), dim)));
    } else if !models.is_empty() {
        let visible = models.len().min(MAX_MODEL_ROWS).min(capacity);
        let start = selected
            .saturating_sub(visible / 2)
            .min(models.len().saturating_sub(visible));
        let end = start + visible;
        for (index, choice) in models[start..end].iter().enumerate() {
            let absolute = start + index;
            let is_selected = absolute == selected;
            let is_current = choice.model == state.current && choice.provider == state.provider;
            let is_default = state.default.as_deref() == Some(choice.model.as_str());
            let mut spans = vec![
                Span::styled(if is_selected { "→ " } else { "  " }, accent),
                Span::styled(if is_current { "✓ " } else { "  " }, accent),
                Span::styled(
                    choice.model.clone(),
                    if is_selected {
                        accent
                    } else {
                        Style::default().fg(app.theme.assistant)
                    },
                ),
                Span::styled(format!(" [{}]", choice.provider), dim),
            ];
            if is_default {
                spans.push(Span::styled(app.t("tui.defaultMark"), dim));
            }
            lines.push(Line::from(spans));
        }
        if start > 0 || end < models.len() {
            lines.push(Line::from(Span::styled(
                format!("  ({}/{})", selected + 1, models.len()),
                dim,
            )));
        }
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            format!(
                "  Model Name: {}",
                crate::config::model_label(&models[selected].model)
            ),
            dim,
        )));
    }

    lines.push(Line::from(""));
    if state.loading {
        lines.push(Line::from(Span::styled(
            app.t("ui.refreshingModelCatalogs"),
            dim,
        )));
    } else if state.refreshed {
        lines.push(Line::from(Span::styled(
            app.t("ui.modelCatalogsRefreshed"),
            Style::default().fg(app.theme.success),
        )));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        app.t("ui.enterToSelectCtrlSToSetAsDefaultEscapeCtrlCToCancel"),
        dim,
    )));
    lines.push(Line::from(""));

    frame.render_widget(Paragraph::new(Text::from(lines)), inner);
}

fn draw_sessions(frame: &mut Frame, app: &App) {
    let Some(state) = &app.sessions else {
        return;
    };
    let area = centered_rect(78, 66, frame.area());
    frame.render_widget(Clear, area);

    let title = if state.renaming {
        app.t("ui.renameSession").to_string()
    } else if state.confirm_delete {
        app.t("ui.deleteSession").to_string()
    } else if state.filter.is_empty() {
        app.t("ui.sessions").to_string()
    } else {
        app.tf("tui.sessionsFiltered", &[("filter", &state.filter)])
    };
    let block = panel(&title, app.theme.accent);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if state.renaming {
        let mut lines = vec![Line::from(Span::styled(
            app.t("ui.renameTheSelectedSession"),
            Style::default().fg(app.theme.info),
        ))];
        if let Some(summary) = state.selected_session() {
            let label = summary
                .name
                .clone()
                .unwrap_or_else(|| summary.preview.clone());
            lines.push(Line::from(Span::styled(
                app.tf("tui.sessionLabel", &[("label", &label)]),
                Style::default().fg(app.theme.assistant),
            )));
        }
        lines.push(Line::from(""));
        lines.push(Line::from(vec![
            Span::styled("> ", Style::default().fg(app.theme.accent)),
            Span::styled(
                state.rename_input.clone(),
                Style::default().fg(app.theme.assistant),
            ),
        ]));
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            app.t("ui.enterSaveEscCancel"),
            Style::default().fg(app.theme.info),
        )));
        frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
        return;
    }

    if state.confirm_delete {
        let label = state
            .selected_session()
            .map(|summary| {
                summary
                    .name
                    .clone()
                    .unwrap_or_else(|| summary.preview.clone())
            })
            .unwrap_or_default();
        let lines = vec![
            Line::from(Span::styled(
                app.tf("tui.deleteSession", &[("label", &label)]),
                Style::default()
                    .fg(app.theme.error)
                    .add_modifier(Modifier::BOLD),
            )),
            Line::from(""),
            Line::from(Span::styled(
                app.t("ui.theSessionFileWillBeMovedToTrashWhenAvailable"),
                Style::default().fg(app.theme.info),
            )),
            Line::from(""),
            Line::from(Span::styled(
                app.t("ui.enterYConfirmEscNCancel"),
                Style::default().fg(app.theme.info),
            )),
        ];
        frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
        return;
    }

    if let Some(error) = &state.error {
        frame.render_widget(
            Paragraph::new(Span::styled(
                app.tf("tui.error", &[("error", error)]),
                Style::default().fg(app.theme.error),
            )),
            inner,
        );
        return;
    }

    let sessions = state.filtered();
    if sessions.is_empty() {
        let message = if state.all.is_empty() {
            app.t("ui.noSessionsForThisProjectYet")
        } else {
            app.t("ui.noMatchingSessions")
        };
        frame.render_widget(
            Paragraph::new(Span::styled(message, Style::default().fg(app.theme.info))),
            inner,
        );
        return;
    }

    let rows = inner.height.saturating_sub(1) as usize;
    let visible = sessions.len().min(MAX_SESSION_ROWS).min(rows.max(1));
    let offset = state
        .selected
        .saturating_sub(visible.saturating_sub(1))
        .min(sessions.len().saturating_sub(visible));
    let now = now_secs();
    let items: Vec<ListItem> = sessions[offset..offset + visible]
        .iter()
        .map(|summary| {
            let name = summary
                .name
                .clone()
                .unwrap_or_else(|| summary.preview.clone());
            let mut meta = format!(
                "{} msg{} · {}",
                summary.message_count,
                if summary.message_count == 1 { "" } else { "s" },
                crate::i18n::relative_time(app.lang, now, summary.modified_at)
            );
            if state.show_paths {
                meta.push_str(&format!(" · {}", summary.cwd));
            } else {
                meta.push_str(&format!(" · {}", &summary.id[..summary.id.len().min(8)]));
            }
            ListItem::new(Line::from(vec![
                Span::styled(
                    format!(" {name} "),
                    Style::default().fg(app.theme.assistant),
                ),
                Span::styled(meta, Style::default().fg(app.theme.info)),
            ]))
        })
        .collect();
    let list = List::new(items)
        .highlight_style(
            Style::default()
                .fg(app.theme.accent)
                .add_modifier(Modifier::BOLD | Modifier::REVERSED),
        )
        .highlight_symbol("> ");
    let mut list_state = ListState::default();
    list_state.select(Some(state.selected.saturating_sub(offset)));
    frame.render_stateful_widget(list, inner, &mut list_state);
}

pub(crate) fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

pub(crate) fn relative_time(now: u64, then: u64) -> String {
    let secs = now.saturating_sub(then);
    if secs < 60 {
        "just now".to_string()
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else if secs < 86400 {
        format!("{}h ago", secs / 3600)
    } else {
        format!("{}d ago", secs / 86400)
    }
}

/// Pads `spans` to `width` and paints the whole row with `bg`, so a selected
/// list row reads as one solid band instead of stopping at its last glyph.
fn filled_line(spans: Vec<Span<'static>>, width: usize, bg: Option<Color>) -> Line<'static> {
    let Some(bg) = bg else {
        return Line::from(spans);
    };
    let used: usize = spans.iter().map(|span| span.content.chars().count()).sum();
    let pad = width.saturating_sub(used);
    let mut spans = spans;
    if pad > 0 {
        spans.push(Span::styled(" ".repeat(pad), Style::default().bg(bg)));
    }
    Line::from(spans).style(Style::default().bg(bg))
}

/// The interactive marketplace browser behind `/marketplaces`.
fn draw_marketplaces(frame: &mut Frame, app: &App) {
    let Some(state) = &app.marketplaces else {
        return;
    };
    let theme = &app.theme;
    let area = centered_rect(90, 88, frame.area());
    frame.render_widget(Clear, area);

    let title = if state.adding {
        " add marketplace ".to_string()
    } else if state.confirm_remove {
        " remove marketplace? ".to_string()
    } else {
        let installed = state.installed_count();
        if installed > 0 {
            format!(
                " marketplaces · {} · {installed} installed ",
                state.all.len()
            )
        } else {
            format!(" marketplaces · {} ", state.all.len())
        }
    };
    let block = panel(&title, theme.accent);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.height == 0 || inner.width == 0 {
        return;
    }

    if state.adding {
        draw_marketplace_add(frame, state, inner, theme, app.lang);
        return;
    }
    if state.confirm_remove {
        draw_marketplace_remove(frame, state, inner, theme, app.lang);
        return;
    }

    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(5),
            Constraint::Min(3),
            Constraint::Length(3),
        ])
        .split(inner);

    draw_marketplace_header(frame, state, rows[0], theme, app.lang);

    let columns = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage(38),
            Constraint::Length(1),
            Constraint::Min(24),
        ])
        .split(rows[1]);

    frame.render_widget(
        Block::default()
            .borders(Borders::LEFT)
            .border_style(Style::default().fg(theme.border)),
        columns[1],
    );

    let detail = Rect {
        x: columns[2].x.saturating_add(1),
        width: columns[2].width.saturating_sub(1),
        ..columns[2]
    };
    draw_marketplace_list(frame, state, columns[0], theme, app.lang);
    draw_marketplace_detail(frame, state, detail, theme, app.lang);
    draw_marketplace_footer(frame, state, rows[2], theme, app.lang);
}

fn draw_marketplace_header(
    frame: &mut Frame,
    state: &crate::tui::app::MarketplacesState,
    area: Rect,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
) {
    let dim = Style::default().fg(theme.dim);
    let lines = vec![
        Line::from(""),
        Line::from(Span::styled(
            crate::i18n::t(
                lang,
                "ui.marketplacesPublishPluginsFromAGitRepositoryOrLocalPath",
            ),
            Style::default().fg(theme.info),
        )),
        Line::from(""),
        Line::from(vec![
            Span::styled("> ", Style::default().fg(theme.accent)),
            Span::styled(state.filter.clone(), Style::default().fg(theme.assistant)),
            if state.filter.is_empty() {
                Span::styled(crate::i18n::t(lang, "ui.filterMarketplacesOrPlugins"), dim)
            } else {
                Span::raw("")
            },
        ]),
        Line::from(""),
    ];
    frame.render_widget(Paragraph::new(lines), area);
    let x = area.x + 2 + state.filter.chars().count() as u16;
    frame.set_cursor_position((x.min(area.x + area.width.saturating_sub(1)), area.y + 3));
}

fn draw_marketplace_list(
    frame: &mut Frame,
    state: &crate::tui::app::MarketplacesState,
    area: Rect,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
) {
    let marketplaces = state.marketplaces();
    if marketplaces.is_empty() {
        let message = if state.all.is_empty() {
            crate::i18n::t(lang, "ui.noMarketplacesYetPressCtrlAToAddOne")
        } else {
            crate::i18n::t(lang, "ui.noMatchingMarketplaces")
        };
        frame.render_widget(
            Paragraph::new(Span::styled(message, Style::default().fg(theme.dim)))
                .wrap(Wrap { trim: true }),
            area,
        );
        return;
    }

    let focused = state.pane == MarketplacePane::Marketplaces;
    let selected = state.selected.min(marketplaces.len() - 1);
    let capacity = area.height.max(1) as usize;
    let start = selected
        .saturating_sub(capacity / 2)
        .min(marketplaces.len().saturating_sub(capacity));
    let end = (start + capacity).min(marketplaces.len());

    let mut lines: Vec<Line> = Vec::new();
    for (offset, marketplace) in marketplaces[start..end].iter().enumerate() {
        let absolute = start + offset;
        let is_selected = absolute == selected;
        let marker = if is_selected {
            if focused {
                "→ "
            } else {
                "· "
            }
        } else {
            "  "
        };
        let name_style = if is_selected && focused {
            Style::default()
                .fg(theme.accent)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme.assistant)
        };
        let installed = marketplace
            .plugins
            .iter()
            .filter(|plugin| plugin.installed)
            .count();
        let mut spans = vec![
            Span::styled(marker, Style::default().fg(theme.accent)),
            Span::styled(truncate(&marketplace.name, 22), name_style),
            Span::styled(
                format!("  {}", marketplace.plugins.len()),
                Style::default().fg(theme.dim),
            ),
        ];
        if installed > 0 {
            spans.push(Span::styled(
                format!("  ✓{installed}"),
                Style::default().fg(theme.success),
            ));
        }
        let bg = (is_selected && focused).then_some(theme.tool_pending_bg);
        lines.push(filled_line(spans, area.width as usize, bg));
    }
    frame.render_widget(Paragraph::new(lines), area);
}

fn draw_marketplace_detail(
    frame: &mut Frame,
    state: &crate::tui::app::MarketplacesState,
    area: Rect,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
) {
    let Some(marketplace) = state.selected_marketplace() else {
        frame.render_widget(
            Paragraph::new(Span::styled(
                crate::i18n::t(lang, "ui.selectAMarketplaceToSeeItsPlugins"),
                Style::default().fg(theme.dim),
            )),
            area,
        );
        return;
    };

    let bold = Modifier::BOLD;
    let installed = marketplace
        .plugins
        .iter()
        .filter(|plugin| plugin.installed)
        .count();
    let mut lines: Vec<Line> = vec![Line::from(Span::styled(
        marketplace.name.clone(),
        Style::default().fg(theme.accent).add_modifier(bold),
    ))];
    if let Some(owner) = &marketplace.owner {
        lines.push(Line::from(Span::styled(
            format!("by {owner}"),
            Style::default().fg(theme.dim),
        )));
    }
    lines.push(Line::from(Span::styled(
        truncate(&marketplace.source, area.width as usize),
        Style::default().fg(theme.info),
    )));
    lines.push(Line::from(Span::styled(
        truncate_path(&marketplace.path.display().to_string(), area.width as usize),
        Style::default().fg(theme.dim),
    )));
    lines.push(Line::from(Span::styled(
        format!(
            "{} plugins · {} installed",
            marketplace.plugins.len(),
            installed
        ),
        Style::default().fg(theme.dim),
    )));
    if let Some(error) = &marketplace.error {
        lines.push(Line::from(Span::styled(
            format!("⚠ {error}"),
            Style::default().fg(theme.error),
        )));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        crate::i18n::t(lang, "ui.plugins"),
        Style::default().fg(theme.tool).add_modifier(bold),
    )));

    let focused = state.pane == MarketplacePane::Plugins;
    let plugins = state.plugins();
    let available = (area.height as usize).saturating_sub(lines.len());
    if plugins.is_empty() {
        let message = if marketplace.plugins.is_empty() {
            crate::i18n::t(lang, "ui.thisMarketplaceListsNoPlugins")
        } else {
            crate::i18n::t(lang, "ui.noMatchingPlugins")
        };
        lines.push(Line::from(Span::styled(
            message.to_string(),
            Style::default().fg(theme.dim),
        )));
    } else if available > 0 {
        let selected = state.plugin_selected.min(plugins.len() - 1);
        let start = selected
            .saturating_sub(available / 2)
            .min(plugins.len().saturating_sub(available.min(plugins.len())));
        let end = (start + available).min(plugins.len());
        for (offset, plugin) in plugins[start..end].iter().enumerate() {
            let absolute = start + offset;
            let is_selected = absolute == selected;
            let marker = if is_selected {
                if focused {
                    "→ "
                } else {
                    "· "
                }
            } else {
                "  "
            };
            let (icon, icon_style) = match (plugin.installed, plugin.enabled) {
                (true, true) => ("✓ ", Style::default().fg(theme.success)),
                (true, false) => ("○ ", Style::default().fg(theme.dim)),
                (false, _) => ("+ ", Style::default().fg(theme.accent)),
            };
            let name_style = if is_selected && focused {
                Style::default().fg(theme.accent).add_modifier(bold)
            } else {
                Style::default().fg(theme.assistant)
            };
            let mut spans = vec![
                Span::styled(marker, Style::default().fg(theme.accent)),
                Span::styled(icon, icon_style),
                Span::styled(plugin.name.clone(), name_style),
            ];
            if let Some(version) = &plugin.version {
                spans.push(Span::styled(
                    format!(" v{version}"),
                    Style::default().fg(theme.dim),
                ));
            }
            if plugin.installed {
                spans.push(Span::styled(
                    if plugin.enabled {
                        crate::i18n::t(lang, "tui.enabledMark")
                    } else {
                        crate::i18n::t(lang, "tui.disabledMark")
                    },
                    Style::default().fg(theme.dim),
                ));
            }
            if let Some(description) = &plugin.description {
                let used: usize = spans.iter().map(|span| span.content.chars().count()).sum();
                let room = (area.width as usize).saturating_sub(used + 4);
                if room > 8 {
                    spans.push(Span::styled(
                        format!("  — {}", truncate(description, room)),
                        Style::default().fg(theme.dim),
                    ));
                }
            }
            let bg = (is_selected && focused).then_some(theme.tool_pending_bg);
            lines.push(filled_line(spans, area.width as usize, bg));
        }
        if start > 0 || end < plugins.len() {
            lines.push(Line::from(Span::styled(
                format!("  ({}/{})", selected + 1, plugins.len()),
                Style::default().fg(theme.dim),
            )));
        }
    }

    frame.render_widget(Paragraph::new(lines), area);
}

fn draw_marketplace_footer(
    frame: &mut Frame,
    state: &crate::tui::app::MarketplacesState,
    area: Rect,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
) {
    let mut lines: Vec<Line> = Vec::new();
    if state.busy {
        lines.push(Line::from(Span::styled(
            crate::i18n::t(lang, "ui.working"),
            Style::default().fg(theme.tool),
        )));
    } else if let Some(error) = &state.error {
        lines.push(Line::from(Span::styled(
            format!("  {error}"),
            Style::default().fg(theme.error),
        )));
    } else if let Some(message) = &state.message {
        lines.push(Line::from(Span::styled(
            format!("  {message}"),
            Style::default().fg(theme.success),
        )));
    } else {
        lines.push(Line::from(""));
    }
    lines.push(Line::from(Span::styled(
        crate::i18n::t(
            lang,
            "ui.moveTabPaneEnterInstallDisableCtrlUUpdateCtrlAAddCtrlXRemoveCtrlRReloadEscClose",
        ),
        Style::default().fg(theme.dim),
    )));
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), area);
}

fn draw_marketplace_add(
    frame: &mut Frame,
    state: &crate::tui::app::MarketplacesState,
    area: Rect,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
) {
    let bold = Modifier::BOLD;
    let lines = vec![
        Line::from(Span::styled(
            crate::i18n::t(lang, "ui.addAMarketplace"),
            Style::default().fg(theme.accent).add_modifier(bold),
        )),
        Line::from(""),
        Line::from(Span::styled(
            crate::i18n::t(lang, "ui.gitURLOwnerRepoShorthandOrLocalPathWithA"),
            Style::default().fg(theme.info),
        )),
        Line::from(Span::styled(
            ".oxide/marketplace.json or .claude-plugin/marketplace.json.",
            Style::default().fg(theme.info),
        )),
        Line::from(""),
        Line::from(vec![
            Span::styled("> ", Style::default().fg(theme.accent)),
            Span::styled(
                state.add_input.clone(),
                Style::default().fg(theme.assistant),
            ),
        ]),
        Line::from(""),
        Line::from(Span::styled(
            crate::i18n::t(lang, "ui.enterAddEscCancel"),
            Style::default().fg(theme.dim),
        )),
    ];
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), area);
    let x = area.x + 2 + state.add_input.chars().count() as u16;
    frame.set_cursor_position((x.min(area.x + area.width.saturating_sub(1)), area.y + 5));
}

fn draw_marketplace_remove(
    frame: &mut Frame,
    state: &crate::tui::app::MarketplacesState,
    area: Rect,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
) {
    let Some(marketplace) = state.selected_marketplace() else {
        return;
    };
    let installed = marketplace
        .plugins
        .iter()
        .filter(|plugin| plugin.installed)
        .count();
    let mut lines = vec![
        Line::from(Span::styled(
            crate::i18n::tf(
                lang,
                "terminal.removeMarketplace",
                &[("name", &marketplace.name)],
            ),
            Style::default()
                .fg(theme.error)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
        Line::from(Span::styled(
            marketplace.source.clone(),
            Style::default().fg(theme.info),
        )),
        Line::from(""),
    ];
    if installed > 0 {
        lines.push(Line::from(Span::styled(
            crate::i18n::tf(
                lang,
                if installed == 1 {
                    "terminal.removeMarketplacePlugin"
                } else {
                    "terminal.removeMarketplacePlugins"
                },
                &[("count", &installed.to_string())],
            ),
            Style::default().fg(theme.info),
        )));
        lines.push(Line::from(""));
    }
    lines.push(Line::from(Span::styled(
        crate::i18n::t(lang, "ui.enterYConfirmEscNCancel"),
        Style::default().fg(theme.dim),
    )));
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), area);
}

#[derive(Clone, Copy)]
struct SuggestionWindow {
    popup: Rect,
    offset: usize,
    count: usize,
}

fn suggestion_window(app: &App, area: Rect) -> Option<SuggestionWindow> {
    if app.suggestions.is_empty() || area.height < 3 || area.width < 6 {
        return None;
    }
    let count = app
        .suggestions
        .len()
        .min(MAX_SUGGESTION_ROWS)
        .min(area.height.saturating_sub(2) as usize);
    if count == 0 {
        return None;
    }
    let height = count as u16 + 2;
    let popup = Rect {
        x: area.x.saturating_add(1),
        y: area.y + area.height.saturating_sub(height),
        // Match Pi's editor width instead of a fixed cap, so a long command
        // name and its description are not clipped on a wide terminal.
        width: area.width.saturating_sub(2),
        height,
    };
    let offset = app
        .suggestion_index
        .saturating_sub(count.saturating_sub(1))
        .min(app.suggestions.len().saturating_sub(count));
    Some(SuggestionWindow {
        popup,
        offset,
        count,
    })
}

pub(crate) fn suggestion_index_at(
    app: &App,
    terminal_area: Rect,
    column: u16,
    row: u16,
) -> Option<usize> {
    let areas = main_areas(terminal_area, app);
    let window = suggestion_window(app, areas[0])?;
    let inner = panel("", app.theme.border).inner(window.popup);
    if column < inner.x
        || column >= inner.x.saturating_add(inner.width)
        || row < inner.y
        || row >= inner.y.saturating_add(inner.height)
    {
        return None;
    }
    Some(window.offset + usize::from(row - inner.y))
}

fn draw_suggestions(frame: &mut Frame, app: &App, area: Rect) {
    let Some(window) = suggestion_window(app, area) else {
        return;
    };
    frame.render_widget(Clear, window.popup);

    let is_command = app.suggestions[0].insert.is_none();
    // The border and the highlight symbol sit outside the item text.
    let content_width = panel("", app.theme.border)
        .inner(window.popup)
        .width
        .saturating_sub(2) as usize;
    let hints = &app.suggestions[window.offset..window.offset + window.count];
    let widest = hints
        .iter()
        .map(|hint| hint.name.chars().count())
        .max()
        .unwrap_or(0);
    // Size the name column to the widest entry so a long command name is not
    // cut off; a fixed cap hid the tail that distinguishes sibling commands.
    // Only the description is sacrificed, and only when space runs out.
    let reserved = if is_command {
        3 + MIN_SUGGESTION_DESCRIPTION
    } else {
        0
    };
    let name_width = widest
        .min(content_width.saturating_sub(1 + reserved))
        .max(1);
    let description_width = content_width.saturating_sub(1 + name_width + 3);
    let items: Vec<ListItem> = hints
        .iter()
        .map(|hint| {
            let prefix = if is_command { "/" } else { "@" };
            let name = if is_command {
                truncate(&hint.name, name_width)
            } else {
                truncate_path(&hint.name, name_width)
            };
            let mut spans = vec![Span::styled(
                format!("{prefix}{name:<name_width$}"),
                Style::default()
                    .fg(app.theme.accent)
                    .add_modifier(Modifier::BOLD),
            )];
            if is_command && !hint.description.is_empty() {
                spans.push(Span::styled(
                    format!("   {}", truncate(&hint.description, description_width)),
                    Style::default().fg(app.theme.info),
                ));
            }
            ListItem::new(Line::from(spans))
        })
        .collect();
    let title = if is_command {
        app.t("ui.commandsClickOrTabToComplete")
    } else {
        app.t("ui.filesClickOrTabToComplete")
    };
    let block = panel(title, app.theme.border);
    let list = List::new(items)
        .block(block)
        .highlight_style(
            Style::default()
                .fg(app.theme.accent)
                .bg(app.theme.tool_pending_bg)
                .add_modifier(Modifier::BOLD),
        )
        .highlight_symbol("› ");
    let mut list_state = ListState::default();
    list_state.select(Some(app.suggestion_index.saturating_sub(window.offset)));
    frame.render_stateful_widget(list, window.popup, &mut list_state);
}

/// Two-row footer: project context above, runtime usage and model controls
/// below. The stats read left-to-right while the active model stays
/// right-aligned, echoing Pi's layout with Oxide's semantic colors.
fn draw_footer(frame: &mut Frame, app: &App, area: Rect) {
    let has_statuses = !app.extension_statuses.is_empty();
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints(if has_statuses {
            vec![
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Length(1),
            ]
        } else {
            vec![Constraint::Length(1), Constraint::Length(1)]
        })
        .split(area);
    let width = area.width as usize;
    let dim = Style::default().fg(app.theme.dim);

    // Row one: where we are, the branch we are on, and the session name.
    let mut location = display_path(&app.cwd);
    if let Some(branch) = &app.git_branch {
        location.push_str(&format!(" ({branch})"));
    }
    if let Some(name) = &app.session_name {
        location.push_str(&format!(" • {name}"));
    }
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_dots(&location, width),
            dim,
        ))),
        rows[0],
    );

    // Row two: usage on the left, the model and thinking level on the right.
    let left = footer_stats(app, dim);
    let model = footer_model(app);
    // The provider names which of several served the response, but only while
    // the row still holds it: Pi drops it rather than squeezing the model.
    let right = if app.available_providers > 1 && !app.provider.is_empty() {
        let named = format!("({}) {model}", app.provider);
        if spans_width(&left) + 2 + text_width(&named) <= width {
            named
        } else {
            model
        }
    } else {
        model
    };
    frame.render_widget(
        Paragraph::new(aligned_row(left, vec![Span::styled(right, dim)], width)),
        rows[1],
    );

    if has_statuses {
        let statuses = app
            .extension_statuses
            .values()
            .map(|text| sanitize_status(text))
            .collect::<Vec<_>>()
            .join(" ");
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                truncate_dots(&statuses, width),
                dim,
            ))),
            rows[2],
        );
    }
}

/// The stats half of the footer: cumulative token usage, the latest cache hit
/// rate, the cost estimate — marked `(sub)` for a subscription provider, whose
/// number is what the plan would have billed — the context gauge with Pi's one
/// decimal, and Pi's `xp` marker when experimental features are on.
fn footer_stats(app: &App, dim: Style) -> Vec<Span<'static>> {
    let mut parts: Vec<Span<'static>> = Vec::new();
    let push = |parts: &mut Vec<Span<'static>>, text: String, style: Style| {
        if !parts.is_empty() {
            parts.push(Span::styled(" ", dim));
        }
        parts.push(Span::styled(text, style));
    };
    if app.tokens_in > 0 {
        push(
            &mut parts,
            format!("↑{}", format_tokens(app.tokens_in)),
            dim,
        );
    }
    if app.tokens_out > 0 {
        push(
            &mut parts,
            format!("↓{}", format_tokens(app.tokens_out)),
            dim,
        );
    }
    if app.tokens_cache_read > 0 {
        push(
            &mut parts,
            format!("R{}", format_tokens(app.tokens_cache_read)),
            dim,
        );
    }
    if app.tokens_cache_write > 0 {
        push(
            &mut parts,
            format!("W{}", format_tokens(app.tokens_cache_write)),
            dim,
        );
    }
    if app.tokens_cache_read + app.tokens_cache_write > 0 {
        if let Some(hit) = app.cache_hit_rate {
            push(&mut parts, format!("CH{hit:.1}%"), dim);
        }
    }
    if app.cost > 0.0 || app.subscription {
        let sub = if app.subscription {
            app.t("ui.sub")
        } else {
            ""
        };
        push(&mut parts, format!("${:.3}{sub}", app.cost), dim);
    }
    if app.context_limit > 0 {
        let auto = if app.auto_compact {
            app.t("usage.auto")
        } else {
            ""
        };
        let (text, color) = if app.context_used > 0 {
            let pct = context_percent_tenths(app.context_used, app.context_limit);
            (
                format!("{pct:.1}%/{}{auto}", format_tokens(app.context_limit)),
                context_color(pct, &app.theme),
            )
        } else {
            (
                format!("?/{}{auto}", format_tokens(app.context_limit)),
                app.theme.dim,
            )
        };
        push(&mut parts, text, Style::default().fg(color));
    }
    if app.experimental {
        if !parts.is_empty() {
            parts.push(Span::styled(" ", dim));
        }
        parts.push(Span::styled("•", dim));
        parts.push(Span::raw(" "));
        parts.push(Span::styled(
            "xp",
            Style::default()
                .fg(app.theme.tool)
                .add_modifier(Modifier::BOLD),
        ));
    }
    parts
}

/// The model half of the footer: the active model and the thinking level the
/// footer has room for.
fn footer_model(app: &App) -> String {
    let mut right = if app.model.is_empty() {
        app.t("ui.noModel").to_string()
    } else {
        app.model.clone()
    };
    if app.show_thinking {
        if app.reasoning == Reasoning::Off {
            right.push_str(app.t("ui.thinkingOff"));
        } else {
            right.push_str(&format!(
                " • {}",
                crate::i18n::t(app.lang, &format!("reasoning.{}", app.reasoning.label()))
                    .to_lowercase()
            ));
        }
    }
    right
}

/// The Portkey spend bar: one full-width row with the user label and the
/// session, today, and month columns, painted with the theme's bar colors.
fn draw_usage_bar(frame: &mut Frame, app: &App, area: Rect) {
    let Some(bar) = &app.usage else {
        return;
    };
    let base = Style::default()
        .bg(app.theme.usage_bar_bg)
        .fg(app.theme.usage_bar_fg);
    let label = Style::default()
        .bg(app.theme.usage_bar_bg)
        .fg(app.theme.usage_bar_label)
        .add_modifier(Modifier::BOLD);
    let lead = format!("→ {} · ", bar.user);
    let columns = truncate_dots(
        &bar.columns(app.cost),
        (area.width as usize).saturating_sub(lead.chars().count()),
    );
    let spans = vec![Span::styled(lead, label), Span::styled(columns, base)];
    frame.render_widget(Paragraph::new(Line::from(spans)).style(base), area);
}

/// The display width of a span group in terminal cells: a CJK glyph is two
/// columns, which is what the terminal gives it and what Pi measures.
fn spans_width(spans: &[Span<'static>]) -> usize {
    spans.iter().map(Span::width).sum()
}

/// The display width of a string in terminal cells.
fn text_width(text: &str) -> usize {
    unicode_width::UnicodeWidthStr::width(text)
}

/// The display width of one character, zero for a combining mark.
fn char_width(ch: char) -> usize {
    unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0)
}

/// The longest prefix of `text` that fits in `width` display cells, never
/// splitting a wide character.
fn take_width(text: &str, width: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for ch in text.chars() {
        let w = char_width(ch);
        if used + w > width {
            break;
        }
        out.push(ch);
        used += w;
    }
    out
}

/// Truncates to `width` display cells with a three-dot ellipsis, matching Pi's
/// footer. When the ellipsis will not fit it is itself clipped, so a very narrow
/// row still ends in dots rather than the text it was truncating.
fn truncate_dots(text: &str, width: usize) -> String {
    if width == 0 {
        return String::new();
    }
    if text_width(text) <= width {
        return text.to_string();
    }
    if text_width("...") >= width {
        return take_width("...", width);
    }
    format!("{}...", take_width(text, width - 3))
}

/// Collapses control characters so an extension status stays on one line.
fn sanitize_status(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Joins the footer's stats and its model on one row the way Pi lays them out:
/// the model right-aligned with at least two spaces before it, the stats
/// truncated with a three-dot ellipsis when they fill the row, and the model
/// truncated without one when only part of it fits. Widths are terminal cells,
/// so a wide character is neither split nor counted as one.
fn aligned_row(left: Vec<Span<'static>>, right: Vec<Span<'static>>, width: usize) -> Line<'static> {
    const GAP: usize = 2;
    let mut left = left;
    let mut left_width = spans_width(&left);
    if left_width > width {
        left = truncate_spans_with(left, width, "...");
        left_width = spans_width(&left);
    }
    let right_width = spans_width(&right);
    if left_width + GAP + right_width <= width {
        let mut spans = left;
        spans.push(Span::raw(" ".repeat(width - left_width - right_width)));
        spans.extend(right);
        return Line::from(spans);
    }
    let available = width.saturating_sub(left_width + GAP);
    if available == 0 {
        return Line::from(left);
    }
    let truncated = truncate_spans_with(right, available, "");
    let truncated_width = spans_width(&truncated);
    let mut spans = left;
    spans.push(Span::raw(
        " ".repeat(width.saturating_sub(left_width + truncated_width)),
    ));
    spans.extend(truncated);
    Line::from(spans)
}

/// The spinner glyph rotates once per tick, so the editor border animates
/// while the agent is working without a separate timer.
fn spinner(since: Option<std::time::Instant>) -> &'static str {
    const FRAMES: [&str; 4] = ["⠋", "⠙", "⠹", "⠸"];
    let tick = since
        .map(|start| start.elapsed().as_millis() / 120)
        .unwrap_or(0);
    FRAMES[(tick as usize) % FRAMES.len()]
}

/// Formats token counts compactly (1234 -> "1.2k").
fn compact_tokens(value: u64) -> String {
    if value >= 1_000_000 {
        format!("{:.1}M", value as f64 / 1_000_000.0)
    } else if value >= 1_000 {
        format!("{:.1}k", value as f64 / 1_000.0)
    } else {
        value.to_string()
    }
}

fn truncate_spans(spans: Vec<Span<'static>>, width: usize) -> Vec<Span<'static>> {
    truncate_spans_with(spans, width, "…")
}

/// Truncates a span group to `width` display cells, never splitting a wide
/// character, and appends `ellipsis` when anything was dropped.
fn truncate_spans_with(
    spans: Vec<Span<'static>>,
    width: usize,
    ellipsis: &str,
) -> Vec<Span<'static>> {
    if spans_width(&spans) <= width {
        return spans;
    }
    if width == 0 {
        return Vec::new();
    }

    let ellipsis = take_width(ellipsis, width);
    let budget = width.saturating_sub(text_width(&ellipsis));
    let mut used = 0;
    // A character that does not fit stops the whole read, not only its own
    // span: continuing would skip the wide glyph and append a narrower later
    // one, so the result would no longer be a prefix of the input. The partial
    // span that hit the edge is kept.
    let mut done = false;
    let mut truncated = Vec::new();
    for span in spans {
        if done || used >= budget {
            break;
        }
        let mut text = String::new();
        for ch in span.content.chars() {
            let w = char_width(ch);
            if used + w > budget {
                done = true;
                break;
            }
            text.push(ch);
            used += w;
        }
        if !text.is_empty() {
            truncated.push(Span::styled(text, span.style));
        }
    }
    if !ellipsis.is_empty() {
        truncated.push(Span::raw(ellipsis));
    }
    truncated
}

fn truncate(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_string();
    }
    if width == 0 {
        return String::new();
    }
    let mut out: String = text.chars().take(width - 1).collect();
    out.push('…');
    out
}

/// Truncates a path from the left so the filename (the distinguishing part)
/// stays visible, snapping to a path separator when one is available.
fn truncate_path(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count <= width {
        return text.to_string();
    }
    if width <= 1 {
        return "…".chars().take(width).collect();
    }
    let tail: String = text.chars().skip(count - (width - 1)).collect();
    let tail = match tail.split_once('/') {
        Some((_, rest)) if !rest.is_empty() => format!("/{rest}"),
        _ => tail,
    };
    let mut out = String::from("…");
    out.push_str(&tail);
    out
}

/// Abbreviate a path under the user's home directory with a leading `~`.
fn display_path(path: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let home = home.to_string_lossy();
        if path == home {
            return "~".to_string();
        }
        if let Some(rest) = path
            .strip_prefix(home.as_ref())
            .and_then(|r| r.strip_prefix('/'))
        {
            return format!("~/{rest}");
        }
    }
    path.to_string()
}

pub(crate) fn context_percent(used: u64, limit: u64) -> u64 {
    context_percent_tenths(used, limit).round() as u64
}

/// The context usage as a percentage with a decimal, which is what Pi's footer
/// prints (`81.0%`). The rounded integer form is what `/usage` reports.
pub(crate) fn context_percent_tenths(used: u64, limit: u64) -> f64 {
    used as f64 / limit as f64 * 100.0
}

/// Context usage color escalates from muted to warning to error, matching Pi's
/// `>90` / `>70` thresholds on the unrounded value.
fn context_color(pct: f64, theme: &crate::theme::Theme) -> Color {
    if pct > 90.0 {
        theme.error
    } else if pct > 70.0 {
        theme.tool
    } else {
        theme.dim
    }
}

/// Formats token counts the way Pi's footer does: `999`, `1.2k`, `12k`,
/// `1.2M`, `12M`.
pub(crate) fn format_tokens(value: u64) -> String {
    if value < 1_000 {
        value.to_string()
    } else if value < 10_000 {
        format!("{:.1}k", value as f64 / 1_000.0)
    } else if value < 1_000_000 {
        format!("{}k", (value as f64 / 1_000.0).round() as u64)
    } else if value < 10_000_000 {
        format!("{:.1}M", value as f64 / 1_000_000.0)
    } else {
        format!("{}M", (value as f64 / 1_000_000.0).round() as u64)
    }
}

/// The editor border color reflects the active thinking level (Pi behavior).
fn reasoning_color(reasoning: Reasoning, theme: &crate::theme::Theme) -> Color {
    match reasoning {
        Reasoning::Auto => theme.thinking_low,
        Reasoning::Off => theme.thinking_off,
        Reasoning::Minimal | Reasoning::Low => theme.thinking_low,
        Reasoning::Medium => theme.thinking_medium,
        Reasoning::High | Reasoning::Xhigh | Reasoning::Max => theme.thinking_high,
    }
}

fn draw_messages(frame: &mut Frame, app: &mut App, area: Rect) {
    let top_pad = MESSAGE_TOP_PAD.min(area.height);
    let inner = Rect {
        x: area.x,
        y: area.y + top_pad,
        // One column stays free on the right for the scrollbar's lane; the
        // transcript itself is flush with the composer's rule on the left.
        width: area.width.saturating_sub(1),
        height: area.height.saturating_sub(top_pad),
    };

    let width = inner.width as usize;
    sync_lines(app, width);

    let total = app.lines.len();
    let view = inner.height;
    app.view_height = view;
    if view > 0 && total <= usize::from(view) {
        app.auto_scroll = true;
    }
    if app.auto_scroll {
        app.scroll = total.saturating_sub(usize::from(view));
    } else {
        app.scroll = app.scroll.min(total.saturating_sub(usize::from(view)));
    }

    let start = app.scroll;
    let end = (start + view as usize).min(app.lines.len());
    // Keep message content inside its own viewport. The separate edge column
    // is cleared explicitly so a panel cannot color it after wrapping or resize.
    let edge = Style::default().fg(app.theme.assistant);
    let mut content = vec![edge_fill(inner.width, edge); top_pad as usize];
    content.extend(
        selection_lines(app, start, end)
            .into_iter()
            .map(|mut line| {
                own_left_edge(&mut line, edge);
                let used = line.width();
                let pad = (inner.width as usize).saturating_sub(used);
                line.spans.push(Span::styled(" ".repeat(pad), edge));
                line
            }),
    );
    content.resize_with(area.height as usize, || edge_fill(inner.width, edge));
    // Every message line is already wrapped to the viewport width, so the
    // paragraph must not wrap again: `Wrap` inserts a phantom empty row before
    // any line that exactly fills the width, which desynchronises the tool
    // panel backgrounds from their text.
    let paragraph = Paragraph::new(content);
    frame.render_widget(
        paragraph,
        Rect {
            width: inner.width,
            ..area
        },
    );
    if area.width > 0 {
        let lane = Rect::new(area.right() - 1, area.y, 1, area.height);
        let blank = edge_fill(1, edge.bg(Color::Reset));
        frame.render_widget(Paragraph::new(vec![blank; area.height as usize]), lane);
    }

    // Pi floats a "jump to latest message" row over the bottom of a transcript
    // the reader has scrolled away from; clicking it (or End) returns to the
    // newest output.
    if let Some(rect) = jump_to_end_rect(app, area) {
        let style = Style::default()
            .bg(app.theme.accent)
            .fg(Color::Black)
            .add_modifier(Modifier::BOLD);
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(jump_to_end_label(app), style))),
            rect,
        );
    }
}

/// Styles the whitespace a row begins with so the frame owns its first cell.
/// A row already starting with a visible glyph owns it; a row that begins with
/// spaces (a list's hanging indent, a thinking body's) would otherwise be a
/// plain space the frame never repaints, and a stray glyph from a reflow would
/// survive there. Only the spaces are restyled, so the text does not move.
fn own_left_edge(line: &mut Line<'static>, edge: Style) {
    let Some(first) = line.spans.first_mut() else {
        return;
    };
    let spaces = first.content.chars().take_while(|c| *c == ' ').count();
    if spaces == 0 {
        return;
    }
    if spaces == first.content.chars().count() {
        first.style = first.style.patch(edge);
        return;
    }
    let text: String = first.content.chars().collect();
    let head: String = text.chars().take(spaces).collect();
    let style = first.style.patch(edge);
    first.content = text.chars().skip(spaces).collect::<String>().into();
    line.spans.insert(0, Span::styled(head, style));
}

/// A blank row wide enough to span `width`, carrying `style` so the terminal
/// repaints it instead of keeping whatever glyph was already in those cells.
fn edge_fill(width: u16, style: Style) -> Line<'static> {
    Line::from(Span::styled(" ".repeat(width as usize), style))
}

/// The visible conversation lines with the active selection background applied.
/// Only the rendered window is cloned, and only while a selection exists.
fn selection_lines(app: &App, start: usize, end: usize) -> Vec<Line<'static>> {
    let Some(selection) = app.selection else {
        return app.lines[start..end].to_vec();
    };
    let highlight = Style::default()
        .bg(app.theme.accent)
        .fg(Color::Black)
        .add_modifier(Modifier::BOLD);
    app.lines[start..end]
        .iter()
        .enumerate()
        .map(|(offset, line)| highlight_line(line, start + offset, &selection, highlight))
        .collect()
}

/// Splits a line's spans so the selected cells carry the highlight style.
fn highlight_line(
    line: &Line<'static>,
    line_index: usize,
    selection: &Selection,
    highlight: Style,
) -> Line<'static> {
    let mut spans: Vec<Span<'static>> = Vec::with_capacity(line.spans.len());
    let mut column = 0usize;
    for span in &line.spans {
        let mut run: Option<(String, bool)> = None;
        for (offset, ch) in span.content.chars().enumerate() {
            let selected = selection.contains(line_index, column + offset);
            match &mut run {
                Some((text, current)) if *current == selected => text.push(ch),
                Some((text, current)) => {
                    spans.push(Span::styled(
                        std::mem::take(text),
                        if *current {
                            span.style.patch(highlight)
                        } else {
                            span.style
                        },
                    ));
                    run = Some((ch.to_string(), selected));
                }
                None => run = Some((ch.to_string(), selected)),
            }
        }
        if let Some((text, selected)) = run {
            spans.push(Span::styled(
                text,
                if selected {
                    span.style.patch(highlight)
                } else {
                    span.style
                },
            ));
        }
        column += span.content.chars().count();
    }
    Line::from(spans).style(line.style)
}

/// Maps a terminal cell to an absolute conversation line and column, for mouse
/// selection. Returns `None` when the cell is outside the message viewport.
/// Columns are clamped to the viewport so drags past an edge still select.
pub(crate) fn message_position_at(
    app: &App,
    terminal_area: Rect,
    column: u16,
    row: u16,
) -> Option<(usize, usize)> {
    let areas = main_areas(terminal_area, app);
    let message_area = areas[0];
    let top_pad = MESSAGE_TOP_PAD.min(message_area.height);
    if message_area.width <= 1 || message_area.height <= top_pad {
        return None;
    }
    let inner = Rect {
        x: message_area.x,
        y: message_area.y + top_pad,
        width: message_area.width.saturating_sub(1),
        height: message_area.height.saturating_sub(top_pad),
    };
    if row < inner.y || row >= inner.y.saturating_add(inner.height) {
        return None;
    }
    let max_column = inner.x.saturating_add(inner.width).saturating_sub(1);
    let column = column.clamp(inner.x, max_column) - inner.x;
    let line = app.scroll + usize::from(row - inner.y);
    Some((line, usize::from(column)))
}

/// The transcript's own rect within the terminal.
pub(crate) fn transcript_area(terminal_area: Rect, app: &App) -> Rect {
    main_areas(terminal_area, app)[0]
}

/// The one-row "jump to latest message" affordance shown when the reader has
/// scrolled away from the newest output. `None` while the end is already on
/// screen, so the caller can render it or test a click against it.
pub(crate) fn jump_to_end_rect(app: &App, area: Rect) -> Option<Rect> {
    if app.auto_scroll || app.lines.is_empty() || area.height == 0 {
        return None;
    }
    let view = app.view_height as usize;
    if app.scroll + view >= app.lines.len() {
        return None;
    }
    let width = text_width(&jump_to_end_label(app)) as u16;
    if width > area.width {
        return None;
    }
    Some(Rect {
        x: area.x + (area.width - width) / 2,
        y: area.bottom().saturating_sub(1),
        width,
        height: 1,
    })
}

/// The URL the cell at `column` of rendered line `line` names, if any, so a
/// click on a link opens the browser instead of starting a text selection.
/// A labelled link is drawn as its label — the target is not in the row's text
/// — so it answers from what the renderer recorded; a bare URL and an `<url>`
/// autolink leave the URL in the text and are found there.
pub(crate) fn link_at(app: &App, line: usize, column: usize) -> Option<String> {
    let row = app.lines.get(line)?;
    if let Some(links) = app.line_links.get(line) {
        if let Some(url) = row_link_at(links, row, column) {
            return Some(url);
        }
    }
    let text: String = row.spans.iter().map(|span| span.content.as_ref()).collect();
    let mut byte = 0usize;
    let mut col = 0usize;
    while byte < text.len() {
        let rest = &text[byte..];
        if let Some((len, url)) = crate::tui::markdown::take_bare_url(rest) {
            let boundary = text[..byte]
                .chars()
                .next_back()
                .map(|c| !c.is_alphanumeric())
                .unwrap_or(true);
            // Columns are terminal cells, so a wide CJK or emoji character
            // takes two of them; measuring in chars would shift the hitbox.
            let width = text_width(url);
            if boundary {
                // A rendered `label (url)` is one link: extend the clickable
                // range back over the label so the whole link answers, as
                // Pi's hyperlink does.
                let mut start = col;
                let before: Vec<char> = text[..byte].chars().collect();
                if before.last() == Some(&'(') {
                    let mut label = &before[..before.len() - 1];
                    while label.last().map(|ch| ch.is_whitespace()).unwrap_or(false) {
                        label = &label[..label.len() - 1];
                    }
                    start = label
                        .iter()
                        .rposition(|ch| ch.is_whitespace())
                        .map(|index| label[..index + 1].iter().map(|ch| char_width(*ch)).sum())
                        .unwrap_or(0);
                }
                if column >= start && column < col + width {
                    return Some(url.to_string());
                }
                byte += len;
                col += width;
                continue;
            }
        }
        let ch = rest.chars().next()?;
        byte += ch.len_utf8();
        col += char_width(ch);
    }
    None
}

/// The URL one of a row's own links names at `column`, from what the renderer
/// recorded when it drew the row. A link covers the characters it was drawn
/// over, and the column the pointer is on is measured in cells, so the row's
/// characters are walked the way they are painted.
fn row_link_at(links: &[RowLink], line: &Line<'_>, column: usize) -> Option<String> {
    if links.is_empty() {
        return None;
    }
    let mut col = 0usize;
    let mut index = 0usize;
    for span in &line.spans {
        for ch in span.content.chars() {
            let width = char_width(ch);
            if let Some(link) = links
                .iter()
                .find(|link| index >= link.start && index < link.end)
            {
                if column >= col && column < col + width {
                    return Some(link.url.clone());
                }
            }
            col += width;
            index += 1;
        }
    }
    None
}

/// The most rows the queued-message list may take, so an unbounded queue
/// cannot squeeze the transcript and composer off a short terminal.
const MAX_PENDING_ROWS: usize = 6;

/// The number of rows the queued-message list takes: one line per queued
/// message plus the dequeue hint, capped by [`MAX_PENDING_ROWS`], or nothing
/// when both queues are empty.
fn pending_message_rows(app: &App) -> usize {
    if app.steering.is_empty() && app.follow_ups.is_empty() {
        return 0;
    }
    (app.queued_count() + 1).min(MAX_PENDING_ROWS)
}

/// Draws the queued steering/follow-up messages above the composer, each named
/// the way Pi names a pending message, with the key that pulls them back. The
/// list is text only (a `Steering` queue keeps the display label beside the
/// message, so a media payload is never cloned for a frame), and it folds the
/// overflow into a count when the area is too short to show every row.
fn draw_pending(frame: &mut Frame, app: &App, area: Rect) {
    if area.height == 0 || area.width == 0 {
        return;
    }
    let width = area.width.saturating_sub(1) as usize;
    let style = Style::default().fg(app.theme.dim);
    let steering = app.steering.labels();
    let follow_ups = app.follow_ups.labels();
    let total = steering.len() + follow_ups.len();
    let rows_available = area.height as usize;
    // Keep the dequeue hint, and a fold row when not every message fits.
    let shown = if total < rows_available {
        total
    } else {
        rows_available.saturating_sub(2)
    };
    let mut rows = Vec::with_capacity(rows_available);
    let push = |prefix: &str, label: &str, rows: &mut Vec<Line<'static>>| {
        let text = label.replace('\n', " ");
        rows.push(Line::from(Span::styled(
            truncate(&format!(" {prefix}: {text}"), width),
            style,
        )));
    };
    for label in steering.iter().take(shown) {
        push(app.t("tui.steering"), label, &mut rows);
    }
    if shown > steering.len() {
        for label in follow_ups.iter().take(shown - steering.len()) {
            push(app.t("tui.followUp"), label, &mut rows);
        }
    }
    let hidden = total.saturating_sub(shown);
    if hidden > 0 {
        let key = if hidden == 1 {
            "tui.moreQueuedOne"
        } else {
            "tui.moreQueued"
        };
        let count = hidden.to_string();
        rows.push(Line::from(Span::styled(
            truncate(&format!(" {}", app.tf(key, &[("count", &count)])), width),
            style,
        )));
    }
    rows.push(Line::from(Span::styled(
        truncate(
            &format!(
                " {}",
                app.tf(
                    "tui.editQueued",
                    &[("key", crate::tui::dequeue_key_label())]
                )
            ),
            width,
        ),
        style,
    )));
    frame.render_widget(Paragraph::new(rows), area);
}

/// Incrementally rebuild rendered lines from the first item explicitly marked
/// dirty. Appends are detected from the cached item count, avoiding full-history
/// hashing on every streamed delta or spinner tick.
fn sync_lines(app: &mut App, width: usize) {
    if app.render_width != width {
        app.lines.clear();
        app.line_joins.clear();
        app.line_links.clear();
        app.line_offsets.clear();
        app.render_dirty_from = Some(0);
        app.render_width = width;
    }

    let count = app.items.len();
    let cached = app.line_offsets.len();
    if cached > count {
        app.mark_render_dirty(count.saturating_sub(1));
    }
    let mut start = app
        .render_dirty_from
        .unwrap_or(cached)
        .min(cached)
        .min(count);
    if start == count && cached == count {
        return;
    }
    // Expanded calls own separate rows. Only a pending call shares updates
    // with its progress, so completed panels can stay cached across ticks.
    while start > 0
        && (!app.expand_tools || matches!(app.items[start], ChatItem::ToolProgress { .. }))
        && is_tool_activity_item(&app.items[start])
        && is_tool_activity_item(&app.items[start - 1])
    {
        start -= 1;
    }

    let cut = app
        .line_offsets
        .get(start)
        .copied()
        .unwrap_or(app.lines.len());
    app.lines.truncate(cut);
    app.line_joins.truncate(cut);
    app.line_links.truncate(cut);
    app.line_offsets.truncate(start);

    let running = app.running_tool.as_ref().map(|(name, started)| Running {
        name: name.as_str(),
        elapsed: started.elapsed(),
        subagent: app.subagent.as_ref(),
    });
    let mut index = start;
    while index < count {
        if !app.expand_tools {
            let end = tool_activity_end(&app.items, index);
            if tool_activity_calls(&app.items[index..end]) > 1 {
                let mut rendered = Rows::default();
                render_tool_activity_summary(
                    &app.items[index..end],
                    width,
                    running,
                    &app.theme,
                    app.lang,
                    &mut rendered,
                );
                let offset = app.lines.len();
                for _ in index..end {
                    app.line_offsets.push(offset);
                }
                app.lines.append(&mut rendered.lines);
                app.line_joins.append(&mut rendered.joins);
                app.line_links.append(&mut rendered.links);
                app.lines.push(Line::from(""));
                app.line_joins.push(Join::Line);
                app.line_links.push(Vec::new());
                index = end;
                continue;
            }
        }
        let mut rendered = Rows::default();
        render_item_themed(
            &app.items[index],
            width,
            app.expand_tools,
            app.show_thinking_blocks,
            &app.theme,
            app.lang,
            running,
            &mut rendered,
        );
        let offset = app.lines.len();
        app.line_offsets.push(offset);
        if !rendered.is_empty() {
            app.lines.append(&mut rendered.lines);
            app.line_joins.append(&mut rendered.joins);
            app.line_links.append(&mut rendered.links);
            // The blank row between two items is the layout's, not the text's.
            app.lines.push(Line::from(""));
            app.line_joins.push(Join::Line);
            app.line_links.push(Vec::new());
        }
        index += 1;
    }
    app.render_dirty_from = None;
}

fn is_tool_activity_item(item: &ChatItem) -> bool {
    matches!(
        item,
        ChatItem::Tool { .. } | ChatItem::ToolProgress { .. } | ChatItem::ToolResult { .. }
    )
}

fn tool_activity_end(items: &[ChatItem], start: usize) -> usize {
    let mut end = start;
    while end < items.len() && is_tool_activity_item(&items[end]) {
        end += 1;
    }
    end
}

fn tool_activity_calls(items: &[ChatItem]) -> usize {
    items
        .iter()
        .filter(|item| matches!(item, ChatItem::Tool { .. } | ChatItem::ToolResult { .. }))
        .count()
}

fn render_tool_activity_summary(
    items: &[ChatItem],
    width: usize,
    running: Option<Running<'_>>,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
    lines: &mut Rows,
) {
    let failed_count = items
        .iter()
        .filter(|item| matches!(item, ChatItem::ToolResult { is_error: true, .. }))
        .count();
    let unresolved = failed_count > 0;
    let mut actions: Vec<(&str, usize)> = Vec::new();
    for item in items {
        let (ChatItem::Tool { name, .. } | ChatItem::ToolResult { name, .. }) = item else {
            continue;
        };
        let action = crate::tools::activity_action(name)
            .map(|key| crate::i18n::t(lang, key))
            .unwrap_or(name);
        if let Some((_, count)) = actions.iter_mut().find(|(label, _)| *label == action) {
            *count += 1;
        } else {
            actions.push((action, 1));
        }
    }
    let mut text = format!(
        "⚙ {}",
        actions
            .iter()
            .map(|(action, count)| format!("{action} {count}"))
            .collect::<Vec<_>>()
            .join(" · ")
    );
    if failed_count > 0 {
        let failed = failed_count.to_string();
        text.push_str(" · ");
        text.push_str(&crate::i18n::tf(
            lang,
            "ui.failedToolCalls",
            &[("count", &failed)],
        ));
    }
    if let Some(active) = running {
        text.push_str(" · ");
        text.push_str(crate::i18n::t(lang, "ui.running"));
        text.push_str(&format!(
            " {} {}",
            active.name,
            activity_summary(
                active.name,
                &tool_args(items, active.name).unwrap_or_default()
            )
        ));
    }
    text.push_str(" · ");
    text.push_str(crate::i18n::t(lang, "ui.ctrlOToExpand"));
    let color = if unresolved {
        theme.error
    } else if running.is_some() {
        theme.tool
    } else {
        theme.dim
    };
    lines.push(Line::from(Span::styled(
        truncate(&text, width),
        Style::default().fg(color),
    )));
}

fn tool_args(items: &[ChatItem], name: &str) -> Option<String> {
    items.iter().rev().find_map(|item| match item {
        ChatItem::Tool {
            name: pending,
            args,
        }
        | ChatItem::ToolResult {
            name: pending,
            args,
            ..
        } if pending == name => Some(args.clone()),
        _ => None,
    })
}

/// The tool call currently running: its name, elapsed time, and the subagent it
/// spawned, if it is a `task` call.
#[derive(Clone, Copy)]
struct Running<'a> {
    name: &'a str,
    elapsed: std::time::Duration,
    subagent: Option<&'a SubagentState>,
}

#[allow(clippy::too_many_arguments)]
fn render_item_themed(
    item: &ChatItem,
    width: usize,
    expand_tools: bool,
    expand_thinking: bool,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
    running: Option<Running<'_>>,
    lines: &mut Rows,
) {
    let bold = Modifier::BOLD;
    match item {
        ChatItem::Banner { info } => render_banner_themed(width, theme, info, lines),
        ChatItem::User(text) => lines.extend(wrapped_with_prefix(
            vec![Span::styled(
                "❯ ",
                Style::default().fg(theme.user).add_modifier(bold),
            )],
            text,
            width,
            Style::default(),
        )),
        ChatItem::Thinking { text, millis } => {
            // Pi renders reasoning as italic, muted text with no panel or
            // background, and collapses it to a bare label once hidden.
            let header_style = Style::default().fg(theme.thinking_text);
            let body_style = header_style.add_modifier(Modifier::ITALIC);
            let label = match millis {
                Some(millis) => crate::i18n::tf(
                    lang,
                    "tui.thoughtFor",
                    &[("duration", &format_duration(*millis))],
                ),
                None => crate::i18n::t(lang, "tui.thinking").to_string(),
            };
            let mut header = vec![
                Span::styled("✦ ", header_style),
                Span::styled(label, header_style.add_modifier(bold)),
            ];
            let empty = text.trim().is_empty();
            if !expand_thinking && !empty {
                header.push(Span::styled(" · ", Style::default().fg(theme.dim)));
                header.push(Span::styled(
                    crate::i18n::t(lang, "ui.ctrlTToExpand"),
                    Style::default().fg(theme.dim),
                ));
            }
            lines.extend(wrapped_with_prefix(header, "", width, Style::default()));
            if empty || !expand_thinking {
                return;
            }
            let text = super::text::sanitize(text);
            // Every row carries the indent, so the body reads as one block; the
            // copy takes it back off the continuations it drew.
            for (segment, join) in wrap(text.trim(), width, 2) {
                lines.push_join(
                    Line::from(vec![Span::raw("  "), Span::styled(segment, body_style)]),
                    join,
                );
            }
        }
        ChatItem::Assistant { text, phase } => {
            let prefix = if *phase == crate::agent::MessagePhase::FinalAnswer {
                vec![Span::styled(
                    "◆ ",
                    Style::default().fg(theme.assistant).add_modifier(bold),
                )]
            } else {
                Vec::new()
            };
            lines.extend(crate::tui::markdown::render_with_prefix(
                text, width, prefix, theme,
            ));
        }
        ChatItem::Tool { name, args } => {
            let inner = box_inner_width(width);
            let mut panel = Rows::default();
            if let Some(path) = file_tool_path(name, args) {
                let (verb, color) = if matches!(name.as_str(), "write" | "edit") {
                    (crate::i18n::t(lang, "composer.edit"), theme.tool)
                } else {
                    (crate::i18n::t(lang, "ui.read"), theme.accent)
                };
                panel.extend(action_lines(verb, &path, color, bold, inner));
            } else if let Some(command) = bash_command(name, args) {
                let mut subject = format!("{command}{}", bash_timeout_suffix(name, args));
                if let Some(elapsed) = running.as_ref().filter(|active| active.name == name) {
                    subject.push_str(&format!(
                        " · Elapsed {}",
                        format_duration(elapsed.elapsed.as_millis() as u64)
                    ));
                }
                panel.extend(action_lines(
                    crate::i18n::t(lang, "ui.run"),
                    &subject,
                    theme.tool,
                    bold,
                    inner,
                ));
            } else {
                let mut subject = format!(" {}", tool_arg_summary(name, args));
                let active = running.as_ref().filter(|active| active.name == name);
                if let Some(active) = active {
                    subject.push_str(&format!(
                        " · Elapsed {}",
                        format_duration(active.elapsed.as_millis() as u64)
                    ));
                }
                panel.extend(wrapped_with_prefix(
                    vec![
                        Span::styled("⚙ ", Style::default().fg(theme.tool)),
                        Span::styled(
                            name.clone(),
                            Style::default().fg(theme.tool).add_modifier(bold),
                        ),
                    ],
                    &subject,
                    inner,
                    Style::default().fg(theme.info),
                ));
                if let Some(state) = active.and_then(|active| active.subagent) {
                    panel.extend(wrapped_with_prefix(
                        vec![
                            Span::styled("↳ ", Style::default().fg(theme.info)),
                            Span::styled(
                                state.agent.clone(),
                                Style::default().fg(theme.info).add_modifier(bold),
                            ),
                        ],
                        &format!(
                            " · {} · {} call(s)",
                            activity_summary(&state.tool, &state.args),
                            state.tools
                        ),
                        inner,
                        Style::default().fg(theme.info),
                    ));
                }
            }
            push_bg_panel(lines, panel, width, theme.tool_pending_bg);
        }
        ChatItem::ToolProgress { name, output } => {
            let mut panel = Rows::default();
            if name != "bash" {
                panel.push(Line::from(vec![
                    Span::styled("⋯ ", Style::default().fg(theme.info)),
                    Span::styled(name.clone(), Style::default().fg(theme.info)),
                ]));
            }
            if !output.trim().is_empty() {
                push_tool_body(
                    &mut panel,
                    output,
                    box_inner_width(width),
                    Style::default().fg(theme.info),
                    expand_tools,
                    tool_preview(name),
                );
            }
            if !panel.is_empty() {
                push_bg_panel(lines, panel, width, theme.tool_pending_bg);
            }
        }
        ChatItem::ToolResult {
            name,
            args,
            output,
            is_error,
            diff,
            millis,
        } => {
            let inner = box_inner_width(width);
            let mut panel = Rows::default();
            let mut bg = theme.tool_success_bg;
            let command = bash_command(name, args);
            let quiet_search = !*is_error && crate::tools::is_empty_search_result(name, output);
            if let Some(diff) = diff {
                let failed = *is_error;
                if failed {
                    bg = theme.tool_error_bg;
                }
                let (verb, color) = if failed {
                    (crate::i18n::t(lang, "ui.editFailed"), theme.error)
                } else {
                    (crate::i18n::t(lang, "ui.edited"), theme.success)
                };
                panel.extend(action_lines(verb, &diff.path, color, bold, inner));
                let (mut body, hidden) = diff_body(diff, expand_tools, inner, theme);
                if !body.is_empty() {
                    panel.push(Line::from(""));
                }
                panel.append(&mut body);
                if let Some(hidden) = hidden {
                    panel.push(collapsed_hint(hidden, theme.info, inner));
                }
                if failed {
                    push_tool_body(
                        &mut panel,
                        output,
                        inner,
                        Style::default().fg(theme.error),
                        expand_tools,
                        tool_preview(name),
                    );
                } else if let Some((_, rest)) = output.split_once("\n\n") {
                    if !rest.trim().is_empty() {
                        push_tool_body(
                            &mut panel,
                            rest,
                            inner,
                            Style::default().fg(theme.info),
                            expand_tools,
                            tool_preview(name),
                        );
                    }
                }
            } else if let Some(path) = file_tool_path(name, args) {
                if name == "read" {
                    if *is_error {
                        bg = theme.tool_error_bg;
                        panel.extend(action_lines(
                            crate::i18n::t(lang, "ui.readFailed"),
                            &path,
                            theme.error,
                            bold,
                            inner,
                        ));
                        panel.push(Line::from(""));
                        push_tool_body(
                            &mut panel,
                            output,
                            inner,
                            Style::default().fg(theme.error),
                            expand_tools,
                            tool_preview(name),
                        );
                    } else {
                        panel.extend(action_lines(
                            crate::i18n::t(lang, "ui.read"),
                            &path,
                            theme.success,
                            bold,
                            inner,
                        ));
                        if !output.trim().is_empty() {
                            panel.push(Line::from(""));
                            push_tool_body(
                                &mut panel,
                                output,
                                inner,
                                Style::default().fg(theme.info),
                                expand_tools,
                                tool_preview(name),
                            );
                        }
                    }
                } else if *is_error {
                    bg = theme.tool_error_bg;
                    panel.extend(action_lines(
                        crate::i18n::t(lang, "ui.editFailed"),
                        &path,
                        theme.error,
                        bold,
                        inner,
                    ));
                    panel.push(Line::from(""));
                    push_tool_body(
                        &mut panel,
                        output,
                        inner,
                        Style::default().fg(theme.error),
                        expand_tools,
                        tool_preview(name),
                    );
                } else {
                    panel.extend(action_lines(
                        crate::i18n::t(lang, "ui.edited"),
                        &path,
                        theme.success,
                        bold,
                        inner,
                    ));
                    if let Some((_, rest)) = output.split_once("\n\n") {
                        if !rest.trim().is_empty() {
                            panel.push(Line::from(""));
                            push_tool_body(
                                &mut panel,
                                rest,
                                inner,
                                Style::default().fg(theme.info),
                                expand_tools,
                                tool_preview(name),
                            );
                        }
                    }
                }
            } else if let Some(command) = &command {
                let exit = bash_exit_code(output);
                let failed = *is_error || exit.is_some_and(|code| code != 0);
                let color = if failed { theme.error } else { theme.success };
                if failed {
                    bg = theme.tool_error_bg;
                }
                let timeout = bash_timeout_suffix(name, args);
                let subject = match exit {
                    Some(code) => format!("{command}{timeout} · exit {code}"),
                    None => format!("{command}{timeout}"),
                };
                let verb = if failed {
                    crate::i18n::t(lang, "ui.runFailed")
                } else {
                    crate::i18n::t(lang, "ui.ran")
                };
                panel.extend(action_lines(verb, &subject, color, bold, inner));
                if exit.is_none() && !output.trim().is_empty() {
                    panel.push(Line::from(""));
                    push_tool_body(
                        &mut panel,
                        output,
                        inner,
                        Style::default().fg(theme.error),
                        expand_tools,
                        tool_preview(name),
                    );
                } else if bash_has_body(output) {
                    panel.push(Line::from(""));
                    push_tool_body(
                        &mut panel,
                        &bash_body(output),
                        inner,
                        Style::default().fg(theme.info),
                        expand_tools,
                        tool_preview(name),
                    );
                }
            } else if quiet_search {
                let subject = crate::tools::search_tool_summary(name, args).unwrap_or_default();
                let mut result = format!("{subject} · 0 matches");
                if *millis > 0 {
                    result.push_str(" · ");
                    result.push_str(&format_duration(*millis));
                }
                panel.extend(action_lines(name, &result, theme.success, bold, inner));
            } else {
                let failed = *is_error;
                if failed {
                    bg = theme.tool_error_bg;
                }
                panel.push(Line::from(vec![
                    Span::styled("↳ ", Style::default().fg(theme.info)),
                    Span::styled(name.clone(), Style::default().fg(theme.info)),
                ]));
                if !output.trim().is_empty() {
                    panel.push(Line::from(""));
                    push_tool_body(
                        &mut panel,
                        output,
                        inner,
                        Style::default().fg(theme.info),
                        expand_tools,
                        tool_preview(name),
                    );
                }
            }
            // Shell timings always show (Pi behavior); other tools only report
            // when they were slow enough to be worth calling out.
            if !quiet_search
                && *millis > 0
                && (command.is_some() || *millis >= TOOL_TIME_THRESHOLD_MS)
            {
                panel.push(Line::from(""));
                panel.push(Line::from(Span::styled(
                    crate::i18n::tf(
                        lang,
                        "terminal.tookDuration",
                        &[("duration", &format_duration(*millis))],
                    ),
                    Style::default().fg(theme.dim),
                )));
            }
            push_bg_panel(lines, panel, width, bg);
        }
        ChatItem::Compaction {
            summary,
            summarized,
            tokens_before,
            read_files,
            modified_files,
        } => {
            // Pi keeps a compaction folded until asked for it: the transcript
            // records that context was summarized rather than painting the whole
            // checkpoint over the conversation. Ctrl+O is the same key that
            // unfolds tool output.
            lines.push(Line::from(Span::styled(
                "[compaction]",
                Style::default().fg(theme.accent).add_modifier(bold),
            )));
            let header = crate::i18n::tf(
                lang,
                "terminal.compactedMessages",
                &[
                    ("count", &summarized.to_string()),
                    ("tokens", &compact_tokens(*tokens_before)),
                ],
            );
            if expand_tools {
                push_wrapped(lines, &header, width, Style::default().fg(theme.dim));
                push_wrapped(lines, summary, width, Style::default().fg(theme.dim));
                if !read_files.is_empty() {
                    push_wrapped(
                        lines,
                        &format!("read: {}", read_files.join(", ")),
                        width,
                        Style::default().fg(theme.info),
                    );
                }
                if !modified_files.is_empty() {
                    push_wrapped(
                        lines,
                        &format!("modified: {}", modified_files.join(", ")),
                        width,
                        Style::default().fg(theme.info),
                    );
                }
            } else {
                push_wrapped(
                    lines,
                    &format!("{header} · Ctrl+O to expand"),
                    width,
                    Style::default().fg(theme.dim),
                );
            }
        }
        ChatItem::Branch { summary } => {
            lines.push(Line::from(Span::styled(
                "[branch]",
                Style::default().fg(theme.accent).add_modifier(bold),
            )));
            if expand_tools {
                push_wrapped(
                    lines,
                    crate::i18n::t(lang, "ui.branchSummary"),
                    width,
                    Style::default().fg(theme.dim).add_modifier(bold),
                );
                push_wrapped(lines, summary, width, Style::default().fg(theme.dim));
            } else {
                push_wrapped(
                    lines,
                    crate::i18n::t(lang, "terminal.expandBranchSummary"),
                    width,
                    Style::default().fg(theme.dim),
                );
            }
        }
        ChatItem::Error(text) => {
            push_wrapped(
                lines,
                &format!("✗ {text}"),
                width,
                Style::default().fg(theme.error),
            );
        }
        ChatItem::Info(text) => {
            push_wrapped(
                lines,
                &format!("· {text}"),
                width,
                Style::default().fg(theme.info),
            );
        }
        ChatItem::Listing { title, rows } => {
            render_listing(title, rows, width, theme, lines);
        }
        ChatItem::Status(text) => {
            push_wrapped(
                lines,
                text,
                width,
                Style::default().fg(theme.info).add_modifier(Modifier::DIM),
            );
        }
        ChatItem::Update {
            version,
            command,
            url,
        } => {
            render_update_themed(width, theme, lang, version, command, url, lines);
        }
        ChatItem::Progress { label, since } => {
            let elapsed = since.elapsed();
            lines.push(Line::from(vec![
                Span::styled(progress_bar(elapsed), Style::default().fg(theme.tool)),
                Span::styled(
                    format!("  {label}… "),
                    Style::default().fg(theme.info).add_modifier(Modifier::DIM),
                ),
                Span::styled(
                    format!("{}s", elapsed.as_secs()),
                    Style::default().fg(theme.dim),
                ),
            ]));
        }
    }
}

/// A fixed-width indeterminate progress bar for a command whose completion is
/// unknown: the filled segment sweeps across the track so the transcript shows
/// movement while the result is being prepared.
fn progress_bar(elapsed: std::time::Duration) -> String {
    const WIDTH: usize = 12;
    const SEGMENT: usize = 3;
    let cycle = WIDTH + SEGMENT;
    let position = (elapsed.as_millis() / 100) as usize % cycle;
    let mut bar = String::with_capacity(WIDTH);
    for index in 0..WIDTH {
        let filled = index <= position && index + SEGMENT > position;
        bar.push(if filled { '█' } else { '░' });
    }
    bar
}

/// Renders the notice that a newer release of this binary exists, the way Pi
/// announces one: a rule, the title, the version with the command that installs
/// it, its changelog, and a rule again.
fn render_update_themed(
    width: usize,
    theme: &crate::theme::Theme,
    lang: crate::i18n::Language,
    version: &str,
    command: &str,
    url: &str,
    lines: &mut Rows,
) {
    let rule = Style::default().fg(theme.accent);
    let rule_line = || Line::from(Span::styled("─".repeat(width.max(1)), rule));
    lines.push(rule_line());
    lines.push(Line::from(Span::styled(
        crate::i18n::t(lang, "tui.updateAvailable"),
        Style::default()
            .fg(theme.accent)
            .add_modifier(Modifier::BOLD),
    )));
    push_wrapped(
        lines,
        &crate::i18n::tf(
            lang,
            "tui.newVersion",
            &[("version", version), ("command", command)],
        ),
        width,
        Style::default().fg(theme.info),
    );
    push_wrapped(
        lines,
        &crate::i18n::tf(lang, "tui.changelog", &[("url", url)]),
        width,
        Style::default().fg(theme.dim),
    );
    lines.push(rule_line());
}

/// Renders the banner as the wordmark on top with the welcome info stacked
/// underneath, falling back to plain text on narrow terminals.
fn render_banner_themed(
    width: usize,
    theme: &crate::theme::Theme,
    info: &[String],
    lines: &mut Rows,
) {
    let art_width = BANNER
        .iter()
        .map(|line| line.chars().count())
        .max()
        .unwrap_or(0);
    if art_width > width {
        lines.push(Line::from(Span::styled(
            "Oxide",
            Style::default()
                .fg(theme.accent)
                .add_modifier(Modifier::BOLD),
        )));
        for (index, entry) in info.iter().enumerate() {
            if index > 0 {
                lines.push(Line::default());
            }
            push_wrapped(lines, entry, width.max(1), Style::default().fg(theme.info));
        }
        return;
    }

    for (index, art) in BANNER.iter().enumerate() {
        let pad = (width - art.chars().count()) / 2;
        lines.push(Line::from(vec![
            Span::raw(" ".repeat(pad)),
            Span::styled((*art).to_string(), art_style(index, theme)),
        ]));
    }
    lines.push(Line::default());
    for (index, entry) in info.iter().enumerate() {
        if index > 0 {
            lines.push(Line::default());
        }
        push_wrapped(lines, entry, width.max(1), Style::default().fg(theme.info));
    }
}

fn art_style(index: usize, theme: &crate::theme::Theme) -> Style {
    Style::default()
        .fg(if index + 1 == BANNER.len() {
            theme.dim
        } else {
            theme.accent
        })
        .add_modifier(Modifier::BOLD)
}

#[cfg(test)]
fn render_item(item: &ChatItem, width: usize, expand_tools: bool, lines: &mut Vec<Line<'static>>) {
    item_lines(
        item,
        width,
        expand_tools,
        true,
        &crate::theme::Theme::dark(),
        None,
        lines,
    );
}

/// The plain lines one item renders to, which is what the tests assert on.
#[cfg(test)]
fn item_lines(
    item: &ChatItem,
    width: usize,
    expand_tools: bool,
    show_thinking: bool,
    theme: &crate::theme::Theme,
    running: Option<Running>,
    lines: &mut Vec<Line<'static>>,
) {
    let mut rows = Rows::default();
    render_item_themed(
        item,
        width,
        expand_tools,
        show_thinking,
        theme,
        crate::i18n::Language::DEFAULT,
        running,
        &mut rows,
    );
    lines.extend(rows.lines);
}

#[cfg(test)]
fn render_banner(width: usize, info: &[String], lines: &mut Vec<Line<'static>>) {
    let mut rows = Rows::default();
    render_banner_themed(width, &crate::theme::Theme::dark(), info, &mut rows);
    lines.extend(rows.lines);
}

/// The composer rule while the agent is busy: the phase, elapsed time, and the
/// queued-message/dequeue hint Pi advertises. What is attached waits in the
/// box itself, so the rule does not count it.
fn busy_status_text(app: &App) -> String {
    let secs = app
        .busy_since
        .map(|start| start.elapsed().as_secs())
        .unwrap_or(0);
    // A tool waiting for an answer makes the composer the answer field, so the
    // rule asks the question instead of the usual working hints.
    if let Some(pending) = &app.pending_approval {
        return format!(
            " {} {} · Esc deny ",
            spinner(app.busy_since),
            app.tf(
                "tui.approve",
                &[("tool", &pending.tool), ("hint", app.t("tui.approvalHint")),],
            )
        );
    }
    // The queued messages are named above the box; the rule only carries the
    // working status and, once there is something to send, the two answers.
    let mut text = format!(" {} {} · {secs}s", spinner(app.busy_since), app.status);
    if !app.input.trim().is_empty() || !app.attachments.is_empty() {
        // The two answers are separated from the phase, so the hint is drawn
        // with the same leading marker in either language.
        text.push_str(&format!(" · {}", app.t("tui.steerQueue")));
    }
    text.push(' ');
    text
}

fn draw_input(frame: &mut Frame, app: &App, area: Rect) {
    // Pi renders the editor as two full-width rules with no side borders,
    // corners or prompt, and embeds the working status in the top rule while
    // keeping the thinking-level color on the rules.
    let border_color = reasoning_color(app.reasoning, &app.theme);
    let area = Rect {
        y: area.y.saturating_add(1),
        height: area.height.saturating_sub(1),
        ..area
    };
    let title = if app.busy {
        vec![Span::styled(
            busy_status_text(app),
            Style::default().fg(app.theme.tool),
        )]
    } else {
        Vec::new()
    };
    let title = truncate_spans(title, area.width.saturating_sub(2) as usize);
    let mut block = Block::default()
        .borders(Borders::TOP | Borders::BOTTOM)
        .border_type(BorderType::Plain)
        .border_style(Style::default().fg(border_color));
    if !title.is_empty() {
        block = block.title(Line::from(title));
    }
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let width = inner.width as usize;
    // The attachments sit above the input as rows of their own, in as many as
    // they take plus the blank row that keeps them off the message.
    let attachments = attachment_rows_taken(app);
    let mut input_area = inner;
    if attachments > 0 {
        let rows = attachment_rows(app, width);
        let height = rows.len() as u16;
        frame.render_widget(Paragraph::new(rows), Rect { height, ..inner });
        input_area = Rect {
            y: inner.y + height + 1,
            height: inner.height.saturating_sub(height + 1),
            ..inner
        };
    }
    let paragraph = Paragraph::new(composer_text(&app.input, &app.theme))
        .wrap(Wrap { trim: false })
        .scroll((composer_input_scroll(app, width), 0));
    frame.render_widget(paragraph, input_area);

    // The composer stays editable while the agent runs so a message can be
    // typed and queued as steering, so keep its caret visible then too.
    if app.connect.is_none() && app.models.is_none() {
        let (cursor_row, cursor_column) =
            input_cursor_position(&app.input, app.input_cursor.min(app.input.len()), width);
        let scroll = composer_input_scroll(app, width) as usize;
        let x = input_area.x + cursor_column.min(width.saturating_sub(1)) as u16;
        let y = input_area.y + cursor_row.saturating_sub(scroll) as u16;
        frame.set_cursor_position((x, y));
    }
}

/// Builds the composer text, keeping explicit newlines as visual lines and
/// highlighting `@path` mentions so the referenced token stands out from the
/// surrounding prose.
fn composer_text<'a>(input: &'a str, theme: &crate::theme::Theme) -> Text<'a> {
    Text::from(
        input
            .split('\n')
            .map(|line| Line::from(mention_spans(line, theme)))
            .collect::<Vec<_>>(),
    )
}

/// The composer's content rows: the attachments it names, the blank row that
/// keeps them off the message, then the input itself.
fn composer_content_rows(app: &App, width: usize) -> usize {
    let attachments = attachment_rows_taken(app);
    let spacer = usize::from(attachments > 0);
    attachments + spacer + composer_input_rows(app, width)
}

/// The rows the composer's pending attachments take: one per attachment, named
/// by the file it was read from or by what it is, with the ones past the cap
/// folded into a count.
fn attachment_rows(app: &App, width: usize) -> Vec<Line<'static>> {
    let style = Style::default().fg(app.theme.dim);
    let shown = app.attachments.len().min(MAX_ATTACHMENT_ROWS);
    let mut rows = Vec::with_capacity(shown + 1);
    for attachment in app.attachments.iter().take(shown) {
        rows.push(Line::from(Span::styled(
            format!(
                " • {}",
                shorten_name(&attachment.display(), width.saturating_sub(3))
            ),
            style,
        )));
    }
    let hidden = app.attachments.len() - shown;
    if hidden > 0 {
        rows.push(Line::from(Span::styled(
            app.tf("tui.moreAttachments", &[("count", &hidden.to_string())]),
            style,
        )));
    }
    rows
}

/// The rows those attachments take, whether or not they are painted.
fn attachment_rows_taken(app: &App) -> usize {
    let shown = app.attachments.len().min(MAX_ATTACHMENT_ROWS);
    shown + usize::from(shown < app.attachments.len())
}

/// The input rows the composer shows: the attachments above it take their room
/// from the input's own cap, so a message box that is already as tall as it
/// goes does not grow past it.
fn composer_input_rows(app: &App, width: usize) -> usize {
    let room = MAX_INPUT_ROWS
        .saturating_sub(attachment_rows_taken(app))
        .max(MIN_INPUT_ROWS);
    input_rows(&app.input, width).min(room)
}

/// The wrapped input row the composer scrolls to, so the caret stays inside
/// the rows left below the attachments.
fn composer_input_scroll(app: &App, width: usize) -> u16 {
    input_scroll(
        &app.input,
        app.input_cursor,
        width,
        composer_input_rows(app, width),
    )
}

/// Shortens a name to `width` columns, dropping the middle so the file name at
/// the end of a long path is the part that survives.
fn shorten_name(name: &str, width: usize) -> String {
    let chars: Vec<char> = name.chars().collect();
    if chars.len() <= width {
        return name.to_string();
    }
    if width <= 1 {
        return "…".to_string();
    }
    let tail = (width - 1) * 2 / 3;
    let head = width - 1 - tail;
    let mut short: String = chars[..head].iter().collect();
    short.push('…');
    short.extend(&chars[chars.len() - tail..]);
    short
}

fn mention_spans<'a>(input: &'a str, theme: &crate::theme::Theme) -> Vec<Span<'a>> {
    let mention = Style::default()
        .fg(theme.accent)
        .bg(theme.tool_pending_bg)
        .add_modifier(Modifier::BOLD | Modifier::UNDERLINED);
    let mut spans = Vec::new();
    let mut end = 0;
    for range in oxide_core::at::mention_ranges(input) {
        if end < range.start {
            spans.push(Span::raw(&input[end..range.start]));
        }
        spans.push(Span::styled(&input[range.clone()], mention));
        end = range.end;
    }
    if end < input.len() || spans.is_empty() {
        spans.push(Span::raw(&input[end..]));
    }
    spans
}

fn input_rows(input: &str, width: usize) -> usize {
    wrap(input, width, 0)
        .len()
        .clamp(MIN_INPUT_ROWS, MAX_INPUT_ROWS)
}

/// The wrapped row an input scrolls to, so the caret stays within the `visible`
/// rows the box shows of it.
fn input_scroll(input: &str, cursor: usize, width: usize, visible: usize) -> u16 {
    let (row, _) = input_cursor_position(input, cursor.min(input.len()), width);
    row.saturating_sub(visible.max(MIN_INPUT_ROWS) - 1) as u16
}

fn input_cursor_position(input: &str, cursor: usize, width: usize) -> (usize, usize) {
    let target = input[..cursor.min(input.len())].chars().count();
    let lines = wrap_layout(input, width);
    let mut row = 0usize;
    for (index, line) in lines.iter().enumerate() {
        let next = lines
            .get(index + 1)
            .map(|next| next.start)
            .unwrap_or(usize::MAX);
        if target < next {
            let column = target
                .saturating_sub(line.start)
                .min(line.end.saturating_sub(line.start));
            return (index, column);
        }
        row = index;
    }
    (row, 0)
}

/// Path argument for a `read`/`write` call, when present.
fn file_tool_path(name: &str, args: &str) -> Option<String> {
    if !matches!(name, "read" | "write" | "edit") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(args).ok()?;
    value
        .get("path")
        .and_then(|v| v.as_str())
        .filter(|path| !path.is_empty())
        .map(str::to_string)
}

/// Render a tool action as `→ Verb <subject>`, wrapping the subject across
/// lines so its full text stays visible instead of being truncated. Every
/// rendered line is capped at `width` characters, mirroring Pi's wrapped
/// tool-call text.
/// Render a tool action header, hanging-indenting continuations under the
/// subject so a long command stays attached to its `Run`/`Ran` verb.
fn action_lines(verb: &str, subject: &str, color: Color, bold: Modifier, width: usize) -> Rows {
    let prefix = vec![
        Span::styled("→ ", Style::default().fg(color)),
        Span::styled(
            verb.to_string(),
            Style::default().fg(color).add_modifier(bold),
        ),
        Span::styled(" ", Style::default().fg(color)),
    ];
    let indent = prefix
        .iter()
        .map(|span| span.content.chars().count())
        .sum::<usize>();
    // `wrap` reserves the indent itself, so the header wraps its subject at
    // `width - indent` and the continuation rows below add that indent back.
    let mut segments = wrap(subject, width, indent).into_iter();
    let (first, _) = segments.next().unwrap_or_default();
    let mut spans = prefix;
    if !first.is_empty() {
        spans.push(Span::styled(first, Style::default().fg(color)));
    }
    let mut out = Rows::default();
    out.push(Line::from(spans));
    for (segment, join) in segments {
        out.push_join(
            Line::from(Span::styled(
                format!("{}{segment}", " ".repeat(indent)),
                Style::default().fg(color),
            )),
            join,
        );
    }
    out
}

/// Render styled `prefix` spans followed by `subject`, wrapping so every line
/// is at most `width` characters. The prefix keeps its styling on the first
/// line and continuation lines use `continuation`.
fn wrapped_with_prefix(
    prefix: Vec<Span<'static>>,
    subject: &str,
    width: usize,
    continuation: Style,
) -> Rows {
    let head: String = prefix.iter().map(|span| span.content.as_ref()).collect();
    let subject = super::text::sanitize(subject);
    let wrapped = wrap(&format!("{head}{subject}"), width, 0);
    let mut out = Rows::default();
    for (index, (line, join)) in wrapped.into_iter().enumerate() {
        if index == 0 && line.starts_with(&head) {
            let rest = line[head.len()..].to_string();
            let mut spans = prefix.clone();
            if !rest.is_empty() {
                spans.push(Span::styled(rest, continuation));
            }
            out.push(Line::from(spans));
        } else {
            out.push_join(Line::from(Span::styled(line, continuation)), join);
        }
    }
    if out.is_empty() {
        out.push(Line::from(prefix));
    }
    out
}

/// Shell command for a `bash` call, flattened to a single line for display.
fn bash_command(name: &str, args: &str) -> Option<String> {
    if name != "bash" {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(args).ok()?;
    let command = value.get("command").and_then(|v| v.as_str())?;
    let command = command.split_whitespace().collect::<Vec<_>>().join(" ");
    if command.is_empty() {
        None
    } else {
        Some(command)
    }
}

fn bash_exit_code(output: &str) -> Option<i32> {
    output
        .lines()
        .rev()
        .find_map(|line| {
            line.strip_prefix("[exit: ")
                .or_else(|| line.strip_prefix("[exit code: "))
        })
        .and_then(|rest| rest.strip_suffix(']'))
        .and_then(|code| code.trim().parse().ok())
}

/// A ` (timeout Ns)` suffix for a `bash` call whose args set a timeout.
fn bash_timeout_suffix(name: &str, args: &str) -> String {
    if name != "bash" {
        return String::new();
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(args) else {
        return String::new();
    };
    match value.get("timeout").and_then(|v| v.as_u64()) {
        Some(millis) if millis > 0 => format!(" (timeout {})", format_duration(millis)),
        _ => String::new(),
    }
}

/// Human-readable duration for tool timing: `420ms`, `1.2s`, `12s`.
fn format_duration(millis: u64) -> String {
    if millis < 1000 {
        return format!("{millis}ms");
    }
    let secs = millis as f64 / 1000.0;
    if secs.fract() == 0.0 {
        format!("{}s", secs as u64)
    } else {
        format!("{secs:.1}s")
    }
}

/// Summarize a tool call's arguments for display. File tools otherwise dump
/// their entire payload (e.g. `write` carries the full file content), so
/// show just the path and a compact size hint instead.
/// A compact one-line description of what a subagent is doing, for the `task`
/// panel under the call that spawned it.
fn activity_summary(tool: &str, args: &str) -> String {
    if let Some(command) = bash_command(tool, args) {
        return truncate(&command, 60);
    }
    if !is_file_tool(tool) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(args) {
            for key in ["pattern", "path", "url", "query", "prompt"] {
                if let Some(text) = value.get(key).and_then(|value| value.as_str()) {
                    return truncate(text, 60);
                }
            }
        }
    }
    truncate(tool_arg_summary(tool, args).trim(), 60)
}

fn tool_arg_summary(name: &str, args: &str) -> String {
    if let Some(summary) = crate::tools::search_tool_summary(name, args) {
        return summary;
    }
    if !is_file_tool(name) {
        return args.to_string();
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(args) else {
        return args.to_string();
    };
    let path = value.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let summary = match name {
        "write" => value
            .get("content")
            .and_then(|v| v.as_str())
            .map(|content| format!("{path} · {} lines", content.lines().count())),
        "edit" => value
            .get("edits")
            .and_then(|v| v.as_array())
            .map(|edits| format!("{path} · {} edit(s)", edits.len())),
        "read" => value
            .get("offset")
            .and_then(|v| v.as_u64())
            .map(|offset| format!("{path} · from line {offset}")),
        _ => None,
    };
    let summary = summary.unwrap_or_else(|| path.to_string());
    if summary.is_empty() {
        args.to_string()
    } else {
        summary
    }
}

/// Columns budgeted for a panel's horizontal padding (` ` + ` `).
const BOX_PAD: usize = 2;
/// Narrowest panel we will draw before letting content spill to the edges.
const BOX_MIN_WIDTH: usize = 4;

/// Width available for content inside a panel of the given outer `width`.
fn box_inner_width(width: usize) -> usize {
    width.max(BOX_MIN_WIDTH).saturating_sub(BOX_PAD).max(1)
}

/// Render `body` as a background-filled panel, matching Pi's tool renderer.
/// Every row is padded to the full width so the fill reads as a solid block.
fn push_bg_panel(lines: &mut Rows, body: Rows, width: usize, bg: Color) {
    let outer = width.max(BOX_MIN_WIDTH);
    let inner = box_inner_width(width);
    let fill = Style::default().bg(bg);
    lines.push(Line::from(Span::styled(" ".repeat(outer), fill)));
    for (line, join) in body.lines.into_iter().zip(body.joins) {
        let used = line.width();
        let pad = inner.saturating_sub(used);
        let mut spans = Vec::with_capacity(line.spans.len() + 3);
        spans.push(Span::styled(" ", fill));
        spans.extend(
            line.spans
                .into_iter()
                .map(|span| Span::styled(span.content, span.style.bg(bg))),
        );
        spans.push(Span::styled(format!("{} ", " ".repeat(pad)), fill));
        // The fill and padding around a panel row are the box, not text: the
        // copy trims them off and the row keeps the join it was drawn with.
        lines.push_join(Line::from(spans), join);
    }
    lines.push(Line::from(Span::styled(" ".repeat(outer), fill)));
}

/// A `bash` result's output with the trailing exit-code line stripped, so the
/// panel holds only the command's own output.
fn bash_body(output: &str) -> String {
    output
        .lines()
        .filter(|line| !line.starts_with("[exit: ") && !line.starts_with("[exit code: "))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Rewrites compact JSON lines in tool output as indented blocks so `gh api`,
/// `curl`, and MCP results read like data instead of one unbroken line. Lines
/// that are not JSON are left untouched.
fn readable_output(text: &str) -> String {
    text.lines()
        .map(|line| {
            let trimmed = line.trim();
            if trimmed.len() < 2 || !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
                return line.to_string();
            }
            match serde_json::from_str::<serde_json::Value>(trimmed) {
                Ok(value) => {
                    serde_json::to_string_pretty(&value).unwrap_or_else(|_| line.to_string())
                }
                Err(_) => line.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A one-line affordance shown when a tool body is shortened, in Pi's own
/// `... (N more lines, Ctrl+O to expand)` shape.
fn collapsed_hint(hidden_lines: usize, color: Color, width: usize) -> Line<'static> {
    collapsed_hint_with(hidden_lines, "more", color, width)
}

/// Like [`collapsed_hint`], but names the end the fold dropped, so a tail
/// preview reads `earlier lines` the way Pi's shell renderer does.
fn collapsed_hint_with(
    hidden_lines: usize,
    direction: &str,
    color: Color,
    width: usize,
) -> Line<'static> {
    let hint = format!("... ({hidden_lines} {direction} lines, Ctrl+O to expand)");
    Line::from(Span::styled(
        truncate(&hint, width),
        Style::default().fg(color),
    ))
}

/// Whether a `bash` result has output beyond the trailing exit-code line.
fn bash_has_body(output: &str) -> bool {
    output
        .lines()
        .filter(|line| !line.starts_with("[exit: ") && !line.starts_with("[exit code: "))
        .any(|line| !line.trim().is_empty())
}

/// How many diff lines to show while the view is collapsed with Ctrl+O.
const DIFF_PREVIEW_LINES: usize = 12;

/// Non-shell tools only report a duration once they take at least this long,
/// so a `grep`/`read` that stalls is visible without cluttering every call.
const TOOL_TIME_THRESHOLD_MS: u64 = 500;

/// Build the colored, line-numbered diff body for a file edit. Returns the
/// visible lines and, when collapsed, how many were hidden.
fn diff_body(
    diff: &DiffPreview,
    expand_tools: bool,
    width: usize,
    theme: &crate::theme::Theme,
) -> (Rows, Option<usize>) {
    let text = super::text::sanitize(&diff.text);
    if text.trim().is_empty() {
        return (Rows::default(), None);
    }
    let all: Vec<&str> = text.lines().collect();
    let limit = if expand_tools {
        all.len()
    } else {
        DIFF_PREVIEW_LINES.min(all.len())
    };
    // Every row of a diff is a line of the diff, even when the pane is too
    // narrow for it: a row that does not fit is truncated rather than wrapped.
    let mut body = Rows::default();
    for line in &all[..limit] {
        body.push(Line::from(Span::styled(
            truncate(line, width),
            diff_line_style(line, theme),
        )));
    }
    let hidden = (limit < all.len()).then_some(all.len() - limit);
    (body, hidden)
}

fn diff_line_style(line: &str, theme: &crate::theme::Theme) -> Style {
    match line.chars().next() {
        Some('+') => Style::default().fg(theme.success),
        Some('-') => Style::default().fg(theme.error),
        _ => Style::default().fg(theme.info),
    }
}

/// A row that fits is a line of the text; one that does not is continuation
/// rows, which the copy joins back onto the line they came from.
fn push_wrapped(lines: &mut Rows, text: &str, width: usize, style: Style) {
    let text = super::text::sanitize(text);
    for (segment, join) in wrap(&text, width, 0) {
        lines.push_join(Line::from(Span::styled(segment, style)), join);
    }
}

/// Wrap one paragraph with a leading indent, so the continuations of a detail
/// or note stay visually attached to the row they belong to. Every row carries
/// the indent the pane drew it with, which the copy takes back off, so the
/// paragraph is copied as the words it is rather than as the shape it took.
fn push_indented_wrapped(lines: &mut Rows, text: &str, indent: usize, width: usize, style: Style) {
    let text = super::text::sanitize(text);
    let width = width.max(1);
    let indent = indent.min(width.saturating_sub(1));
    for (segment, join) in wrap(&text, width, indent) {
        lines.push_join(
            Line::from(vec![
                Span::raw(" ".repeat(indent)),
                Span::styled(segment, style),
            ]),
            join,
        );
    }
}

/// Color a [`Tone`] against the active theme. There is no dedicated warning
/// slot, so `tool` (yellow) carries caution states like `Needs Auth`.
fn tone_style(tone: Tone, theme: &crate::theme::Theme) -> Style {
    match tone {
        Tone::Plain => Style::default().fg(theme.info),
        Tone::Success => Style::default().fg(theme.success),
        Tone::Warning => Style::default().fg(theme.tool),
        Tone::Error => Style::default().fg(theme.error),
        Tone::Dim => Style::default().fg(theme.dim),
    }
}

/// Render a [`ChatItem::Listing`]: a titled block whose rows align their name
/// and status columns, color the status by tone, and hang-wrap long details
/// and notes under their row.
fn render_listing(
    title: &str,
    rows: &[ListRow],
    width: usize,
    theme: &crate::theme::Theme,
    lines: &mut Rows,
) {
    let width = width.max(1);
    push_wrapped(
        lines,
        &format!("· {title}"),
        width,
        Style::default().fg(theme.info).add_modifier(Modifier::BOLD),
    );
    if rows.is_empty() {
        push_indented_wrapped(lines, "(none)", 2, width, Style::default().fg(theme.dim));
        return;
    }
    let name_width = rows
        .iter()
        .map(|row| text_width(&row.name))
        .max()
        .unwrap_or(0);
    let status_width = rows
        .iter()
        .filter_map(|row| row.status.as_deref().map(text_width))
        .max()
        .unwrap_or(0);
    let name_style = Style::default()
        .fg(theme.assistant)
        .add_modifier(Modifier::BOLD);
    let detail_style = Style::default().fg(theme.dim);
    for row in rows {
        let pad_name = row.status.is_some() || row.detail.is_some();
        let mut header_width = 2 + if pad_name {
            name_width
        } else {
            text_width(&row.name)
        };
        let mut spans = vec![Span::raw("  ")];
        spans.push(Span::styled(
            if pad_name {
                format!(
                    "{}{}",
                    row.name,
                    " ".repeat(name_width.saturating_sub(text_width(&row.name)))
                )
            } else {
                row.name.clone()
            },
            name_style,
        ));
        if let Some(status) = &row.status {
            spans.push(Span::raw("  "));
            header_width += 2;
            let (text, len) = if row.detail.is_some() {
                (
                    format!(
                        "{status}{}",
                        " ".repeat(status_width.saturating_sub(text_width(status)))
                    ),
                    status_width,
                )
            } else {
                (status.clone(), text_width(status))
            };
            header_width += len;
            spans.push(Span::styled(text, tone_style(row.tone, theme)));
        }
        match &row.detail {
            Some(detail) if header_width + 2 + text_width(detail) <= width => {
                spans.push(Span::raw("  "));
                spans.push(Span::styled(detail.clone(), detail_style));
                lines.push(Line::from(spans));
            }
            Some(detail) => {
                lines.push(Line::from(spans));
                push_indented_wrapped(lines, detail, 4, width, detail_style);
            }
            None => lines.push(Line::from(spans)),
        }
        for note in &row.notes {
            push_indented_wrapped(lines, note, 4, width, detail_style);
        }
    }
}

/// Spaces added to wrapped tool-output continuations so a long line stays
/// visually attached to its own prefix (e.g. a `file:line:` match header)
/// instead of reading as a new entry.
const TOOL_WRAP_INDENT: usize = 2;

/// Wrap a tool output body for display in a panel. Lines that fit are emitted
/// unchanged; wrapped continuations are indented so `grep`/`bash` output keeps
/// its `file:line:` structure readable.
fn push_tool_output(lines: &mut Rows, text: &str, width: usize, style: Style) {
    let width = width.max(1);
    let indent = TOOL_WRAP_INDENT.min(width.saturating_sub(1));
    for raw in text.split('\n') {
        if text_width(raw) <= width {
            lines.push(Line::from(Span::styled(raw.to_string(), style)));
            continue;
        }
        // The continuation rows are indented so a long `file:line:` entry stays
        // visually attached to its own match; the copy strips that indent again
        // and puts the words back on the row they belong to.
        for (segment, join) in wrap(raw, width, indent) {
            let segment = match join {
                Join::Line => segment,
                _ => format!("{}{segment}", " ".repeat(indent)),
            };
            lines.push_join(Line::from(Span::styled(segment, style)), join);
        }
    }
}

/// Default lines of a tool body shown before the `Ctrl+O` expand hint, so
/// every panel stays short enough to scan.
const TOOL_PREVIEW_LINES: usize = 10;
/// Shell output is previewed from its tail, where a command's result and any
/// error land, as Pi's own shell renderer does.
const BASH_PREVIEW_LINES: usize = 5;
/// Code search results benefit from more context than a shell tail.
const GREP_PREVIEW_LINES: usize = 15;
/// File and directory listings show the most entries before collapsing.
const LIST_PREVIEW_LINES: usize = 20;

/// Which end of a long tool body to keep in the collapsed preview.
#[derive(Clone, Copy)]
enum Preview {
    Head(usize),
    Tail(usize),
}

/// Per-tool preview budgets: a shell command keeps its newest lines, searches
/// keep more from the top, and everything else uses the default.
fn tool_preview(name: &str) -> Preview {
    match name {
        "bash" => Preview::Tail(BASH_PREVIEW_LINES),
        "grep" => Preview::Head(GREP_PREVIEW_LINES),
        "find" | "ls" => Preview::Head(LIST_PREVIEW_LINES),
        _ => Preview::Head(TOOL_PREVIEW_LINES),
    }
}

/// Render a tool body readably and keep it short: compact JSON lines are
/// expanded, and output longer than the tool's preview budget is cut with a
/// hint to expand. A tail preview puts the hint first so the newest lines read
/// last, like Pi's shell renderer.
fn push_tool_body(
    lines: &mut Rows,
    text: &str,
    width: usize,
    style: Style,
    expand_tools: bool,
    preview: Preview,
) {
    let readable = readable_output(&super::text::sanitize(text));
    let all: Vec<&str> = readable.lines().collect();
    if !expand_tools {
        if let Preview::Tail(limit) = preview {
            if let Some((text, more)) = oxide_core::tools::bash_warning_preview(&readable, limit) {
                let color = style.fg.unwrap_or(Color::Reset);
                lines.push(collapsed_hint(more, color, width));
                push_tool_output(lines, &text, width, style);
                return;
            }
        }
    }
    let limit = match preview {
        Preview::Head(limit) | Preview::Tail(limit) => limit,
    };
    if expand_tools || all.len() <= limit {
        push_tool_output(lines, &readable, width, style);
        return;
    }
    let color = style.fg.unwrap_or(Color::Reset);
    match preview {
        Preview::Head(_) => {
            push_tool_output(lines, &all[..limit].join("\n"), width, style);
            lines.push(Line::from(""));
            lines.push(collapsed_hint(all.len() - limit, color, width));
        }
        Preview::Tail(_) => {
            lines.push(collapsed_hint_with(
                all.len() - limit,
                "earlier",
                color,
                width,
            ));
            push_tool_output(lines, &all[all.len() - limit..].join("\n"), width, style);
        }
    }
}

/// A visually wrapped composer line: its rendered text plus the character
/// range of the source it covers.
struct WrapLine {
    text: String,
    start: usize,
    end: usize,
    join: Join,
}

/// Wraps text the same way ratatui's `Paragraph` does, reporting the source
/// character range for every visual line so cursor placement stays in sync.
fn wrap_layout(text: &str, width: usize) -> Vec<WrapLine> {
    let width = width.max(1);
    let mut out = Vec::new();
    let segments: Vec<&str> = text.split('\n').collect();
    let last = segments.len().saturating_sub(1);
    let mut base = 0usize;
    for (index, raw) in segments.into_iter().enumerate() {
        out.extend(wrap_segment(raw, width, base));
        base += raw.chars().count();
        if index != last {
            base += 1;
        }
    }
    out
}

fn wrap_segment(raw: &str, width: usize, base: usize) -> Vec<WrapLine> {
    if raw.is_empty() {
        return vec![WrapLine {
            text: String::new(),
            start: base,
            end: base,
            join: Join::Line,
        }];
    }
    let chars: Vec<(char, usize)> = raw
        .chars()
        .enumerate()
        .map(|(offset, ch)| (ch, base + offset))
        .collect();
    let mut lines: Vec<WrapLine> = Vec::new();
    let mut pending_line: Vec<(char, usize)> = Vec::new();
    let mut line_width = 0usize;
    let mut pending_word: Vec<(char, usize)> = Vec::new();
    let mut word_width = 0usize;
    let mut pending_ws: Vec<(char, usize)> = Vec::new();
    let mut ws_width = 0usize;
    let mut non_ws_prev = false;
    // The first row of a segment starts a line of the text; every row after it
    // is one the pane wrapped, which is what the copy needs to know.
    let mut first = true;

    fn flush(
        line: &mut Vec<(char, usize)>,
        lines: &mut Vec<WrapLine>,
        base: usize,
        first: &mut bool,
    ) {
        if line.is_empty() {
            return;
        }
        let start = line.first().map(|&(_, index)| index).unwrap_or(base);
        let end = line.last().map(|&(_, index)| index + 1).unwrap_or(start);
        let text: String = line.iter().map(|&(ch, _)| ch).collect();
        // The row continues the one above it unless the text starts a new line
        // here. The wrap broke at whitespace — which the row may carry at its
        // start or have had dropped before it — when it did not split a word,
        // and a split leaves the two rows contiguous in the source.
        let previous_end = lines.last().map(|previous| previous.end).unwrap_or(start);
        let join = if *first {
            Join::Line
        } else if text.starts_with(char::is_whitespace) || start > previous_end {
            Join::Space { prefix: 0 }
        } else {
            Join::Word { prefix: 0 }
        };
        *first = false;
        lines.push(WrapLine {
            text,
            start,
            end,
            join,
        });
        line.clear();
    }

    for &(ch, index) in &chars {
        let cells = char_width(ch);
        if cells > width {
            continue;
        }
        let is_ws = ch.is_whitespace();
        let word_found = non_ws_prev && is_ws;
        let untrimmed_overflow = pending_line.is_empty() && word_width + ws_width + cells > width;

        if word_found || untrimmed_overflow {
            pending_line.append(&mut pending_ws);
            line_width += ws_width;
            ws_width = 0;
            pending_line.append(&mut pending_word);
            line_width += word_width;
            word_width = 0;
        }

        let line_full = cells > 0 && line_width >= width;
        let pending_word_overflow = line_width + ws_width + word_width + cells > width;

        if line_full || pending_word_overflow {
            let mut remaining = width.saturating_sub(line_width);
            flush(&mut pending_line, &mut lines, base, &mut first);
            line_width = 0;
            while !pending_ws.is_empty() && remaining > 0 {
                let cells = char_width(pending_ws.remove(0).0);
                ws_width = ws_width.saturating_sub(cells);
                remaining = remaining.saturating_sub(cells);
            }
            if is_ws && pending_ws.is_empty() {
                continue;
            }
        }

        if is_ws {
            ws_width += cells;
            pending_ws.push((ch, index));
        } else {
            word_width += cells;
            pending_word.push((ch, index));
        }
        non_ws_prev = !is_ws;
    }

    pending_line.append(&mut pending_ws);
    pending_line.append(&mut pending_word);
    flush(&mut pending_line, &mut lines, base, &mut first);
    if lines.is_empty() {
        lines.push(WrapLine {
            text: String::new(),
            start: base,
            end: base,
            join: Join::Line,
        });
    }
    lines
}

/// Wraps `text` the way ratatui's `Paragraph` does, reserving `indent` columns
/// on the left of every row the wrap continues. Alongside each row's text comes
/// how it attaches to the row above it: a row the pane wrapped — not one the
/// text itself starts — carries the separator its copy needs, so the line the
/// pane happened to break is not the line the reader gets back.
fn wrap(text: &str, width: usize, indent: usize) -> Vec<(String, Join)> {
    let width = width.max(1);
    let content = width.saturating_sub(indent).max(1);
    wrap_layout(text, content)
        .into_iter()
        .map(|line| (line.text, line.join))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rows a wrap produced, which is what the assertions read.
    fn segments(text: &str, width: usize) -> Vec<String> {
        wrap(text, width, 0)
            .into_iter()
            .map(|(segment, _)| segment)
            .collect()
    }

    #[test]
    fn input_rows_grows_and_clamps() {
        assert_eq!(input_rows("", 10), MIN_INPUT_ROWS);
        assert_eq!(input_rows("hello", 10), MIN_INPUT_ROWS);
        assert_eq!(input_rows("hello\nworld", 10), 2);
        assert_eq!(input_rows(&"a".repeat(200), 10), MAX_INPUT_ROWS);
    }

    #[test]
    fn progress_bar_keeps_its_width_as_it_sweeps() {
        let start = progress_bar(std::time::Duration::ZERO);
        let later = progress_bar(std::time::Duration::from_millis(500));
        assert_eq!(start.chars().count(), later.chars().count());
        assert!(start.chars().all(|ch| ch == '█' || ch == '░'));
        assert_ne!(start, later);
    }

    #[test]
    fn progress_item_renders_a_bar_and_label() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Progress {
                label: "Loading plugins".into(),
                since: std::time::Instant::now(),
            },
            80,
            false,
            &mut lines,
        );
        let text: String = lines
            .iter()
            .flat_map(|line| line.spans.iter())
            .map(|span| span.content.as_ref())
            .collect();
        assert!(text.contains("Loading plugins"));
        assert!(text.contains('█') || text.contains('░'));
    }

    #[test]
    fn input_scroll_follows_cursor() {
        assert_eq!(input_scroll("hi", 2, 10, MAX_INPUT_ROWS), 0);
        assert_eq!(
            input_scroll(&"a".repeat(200), 200, 10, MAX_INPUT_ROWS),
            (20 - MAX_INPUT_ROWS) as u16
        );
        assert_eq!(input_scroll(&"a".repeat(200), 5, 10, MAX_INPUT_ROWS), 0);
        // Fewer rows to show the same input in scrolls it further, and a box
        // with none left still shows something.
        assert_eq!(input_scroll(&"a".repeat(200), 200, 10, 5), 15);
        assert_eq!(input_scroll(&"a".repeat(200), 200, 10, 0), 19);
    }

    #[test]
    fn input_cursor_position_handles_wrapping_and_newlines() {
        assert_eq!(input_cursor_position("hello", 2, 10), (0, 2));
        assert_eq!(input_cursor_position("hello\nworld", 8, 10), (1, 2));
        assert_eq!(input_cursor_position("abcdefghijk", 11, 5), (2, 1));
    }

    #[test]
    fn whitespace_only_input_stays_on_one_line() {
        assert_eq!(segments(" ", 10), [" "]);
        assert_eq!(segments("   ", 10), ["   "]);
        assert_eq!(input_rows(" ", 10), MIN_INPUT_ROWS);
        assert_eq!(input_cursor_position(" ", 1, 10), (0, 1));
        assert_eq!(input_cursor_position("  ", 2, 10), (0, 2));
    }

    #[test]
    fn a_copy_is_the_same_text_however_wide_the_pane_is() {
        let line = "reading /Users/jayson/Desktop/Earlier Lines.png: Operation not permitted (os error 1) \
             — this app may not read that file: macOS keeps the Desktop, Documents and Downloads \
             folders behind a per-app grant, so allow this app under System Settings, or copy the \
             file into the project";
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::ToolResult {
            name: "read".into(),
            args: "{\"filePath\":\"/Users/jayson/Desktop/Earlier Lines.png\"}".into(),
            output: line.into(),
            is_error: true,
            diff: None,
            millis: 0,
        });

        let mut copies = Vec::new();
        let mut rows = Vec::new();
        for width in [40, 60, 100] {
            sync_lines(&mut app, width);
            rows.push(app.lines.len());
            copies.push(app.transcript_text());
        }

        assert!(
            rows[0] != rows[1] && rows[1] != rows[2],
            "the pane re-wrapped: {rows:?}"
        );
        assert_eq!(copies[0], copies[1], "the width is not part of the text");
        assert_eq!(copies[1], copies[2], "the width is not part of the text");
        assert!(
            copies[0].contains(line),
            "the copy is the line the tool printed: {}",
            copies[0]
        );
    }

    #[test]
    fn a_copy_carries_a_wrapped_paragraph_as_the_text_it_is() {
        let paragraph = "Reading the file was refused because the folder it sits in is behind a \
             per-app grant the run was never allowed to use, and the hint names the app to allow \
             rather than the tool that failed to read it";
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Assistant {
            text: paragraph.into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        sync_lines(&mut app, 60);

        assert!(app.lines.len() > 2, "the pane wrapped the paragraph");
        let copied = app.transcript_text();
        assert!(copied.ends_with(paragraph), "copied: {copied}");
    }

    #[test]
    fn a_copy_rejoins_a_tool_line_the_pane_wrapped() {
        let line = "/Users/jayson/Desktop/Earlier Lines.png: Operation not permitted (os error 1)";
        let mut rows = Rows::default();
        push_tool_output(&mut rows, line, 40, Style::default());

        assert!(rows.lines.len() > 1, "the pane wrapped the line");
        let rendered: Vec<String> = rows.lines.iter().map(|line| line_text(line)).collect();
        assert!(
            rendered[0].starts_with('/') && rendered[1].starts_with("  "),
            "the pane still hangs the continuation off its line: {rendered:?}"
        );
        let copied = crate::tui::rows::text(
            rows.lines
                .iter()
                .zip(&rows.joins)
                .map(|(line, join)| (line_text(line), *join)),
        );
        assert_eq!(copied, line);
    }

    #[test]
    fn adjacent_tools_share_one_activity_line_until_ctrl_o_expands_them() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::ToolResult {
            name: "read".into(),
            args: "{\"path\":\"src/one.rs\"}".into(),
            output: "one".into(),
            is_error: false,
            diff: None,
            millis: 4,
        });
        sync_lines(&mut app, 80);
        let single = app
            .lines
            .iter()
            .map(line_text)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(single.contains("src/one.rs"), "{single}");

        app.items.push(ChatItem::ToolResult {
            name: "edit".into(),
            args: "{\"path\":\"src/two.rs\"}".into(),
            output: "oldText matched twice".into(),
            is_error: true,
            diff: None,
            millis: 7,
        });
        sync_lines(&mut app, 80);
        let grouped = app
            .lines
            .iter()
            .map(line_text)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(grouped.contains("Read 1 · Edited 1"), "{grouped}");
        assert!(grouped.contains("1 failed"), "{grouped}");
        assert!(grouped.contains("Ctrl+O to expand"), "{grouped}");
        assert_eq!(app.line_offsets.len(), 2);

        app.items.push(ChatItem::ToolResult {
            name: "read".into(),
            args: "{\"path\":\"src/two.rs\"}".into(),
            output: "corrected".into(),
            is_error: false,
            diff: None,
            millis: 3,
        });
        sync_lines(&mut app, 80);
        let recovered = app
            .lines
            .iter()
            .map(line_text)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(recovered.contains("Read 2 · Edited 1"), "{recovered}");
        assert!(!recovered.contains("recovered"), "{recovered}");
        assert!(recovered.contains("1 failed"), "{recovered}");

        app.expand_tools = true;
        app.render_dirty_from = Some(0);
        sync_lines(&mut app, 80);
        let expanded = app
            .lines
            .iter()
            .map(line_text)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(expanded.contains("src/one.rs"), "{expanded}");
        assert!(expanded.contains("src/two.rs"), "{expanded}");
        assert!(expanded.contains("oldText matched twice"), "{expanded}");
    }

    #[test]
    fn a_thinking_body_is_indented_on_every_row_it_wraps() {
        let body =
            "the refused read is behind a per-app grant the app above the run holds, so the \
             hint names that app rather than the tool that failed to read it";
        let mut rows = Rows::default();
        render_item_themed(
            &ChatItem::Thinking {
                text: body.into(),
                millis: None,
            },
            40,
            false,
            true,
            &crate::theme::Theme::dark(),
            crate::i18n::Language::DEFAULT,
            None,
            &mut rows,
        );
        let rendered: Vec<String> = rows.lines.iter().map(|line| line_text(line)).collect();
        assert!(
            rendered.len() > 2,
            "the pane wrapped the body: {rendered:?}"
        );
        for row in &rendered[1..] {
            assert!(
                row.starts_with("  "),
                "not indented under the header: {row:?}"
            );
        }
        let copied = crate::tui::rows::text(
            rows.lines
                .iter()
                .zip(&rows.joins)
                .map(|(line, join)| (line_text(line), *join)),
        );
        assert!(copied.ends_with(body), "copied: {copied}");
    }

    #[test]
    fn a_tool_action_wraps_its_subject_where_the_prefix_leaves_it() {
        let width = 32;
        let indent = "→ Read ".chars().count();
        let subject = "count the words in here";
        assert!(subject.chars().count() + indent <= width);
        assert!(subject.chars().count() + 2 * indent > width);

        let rows = action_lines("Read", subject, Color::Reset, Modifier::BOLD, width);
        let rendered: Vec<String> = rows.lines.iter().map(|line| line_text(line)).collect();
        assert_eq!(
            rendered.len(),
            1,
            "the prefix is reserved once: {rendered:?}"
        );

        let long = "count the words in a much longer command line than that one";
        let rows = action_lines("Read", long, Color::Reset, Modifier::BOLD, width);
        let rendered: Vec<String> = rows.lines.iter().map(|line| line_text(line)).collect();
        assert!(rendered.len() > 1, "the pane wrapped the command");
        for row in &rendered {
            assert!(
                row.chars().count() <= width,
                "{row:?} is wider than {width}"
            );
        }
        assert!(rendered[1].starts_with(&" ".repeat(indent)));
        let copied = crate::tui::rows::text(
            rows.lines
                .iter()
                .zip(&rows.joins)
                .map(|(line, join)| (line_text(line), *join)),
        );
        assert_eq!(copied, format!("→ Read {long}"));
    }

    #[test]
    fn render_cache_rebuilds_only_from_the_dirty_item() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::User("first".into()));
        app.push_assistant_delta("second".into());
        sync_lines(&mut app, 40);
        let first_offset = app.line_offsets[0];

        app.push_assistant_delta(" updated".into());
        assert_eq!(app.render_dirty_from, Some(1));
        sync_lines(&mut app, 40);

        assert_eq!(app.line_offsets[0], first_offset);
        assert!(app
            .lines
            .iter()
            .any(|line| line_text(line).contains("updated")));
        assert_eq!(app.render_dirty_from, None);
    }

    #[test]
    fn the_composer_names_what_is_attached_to_the_message() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.busy = true;
        app.status = "thinking...".into();
        app.add_attachment_from(
            crate::llm::ContentPart::ImageUrl {
                image_url: crate::llm::ImageUrl {
                    url: "data:image/png;base64,AAAA".into(),
                    detail: None,
                },
            },
            std::path::PathBuf::from("/tmp/shot.png"),
        );

        let rows = attachment_rows(&app, 80);
        let text: String = rows
            .iter()
            .flat_map(|line| line.spans.iter())
            .map(|span| span.content.as_ref())
            .collect();
        assert!(text.contains("/tmp/shot.png"), "{text}");

        // The rule carries the phase and the hint, not a second count of what
        // the box is already showing.
        let status = busy_status_text(&app);
        assert!(status.contains("thinking..."), "{status}");
        assert!(!status.contains("attachment"), "{status}");
        assert!(status.contains("Enter queue"), "{status}");
    }

    #[test]
    fn a_paste_that_named_no_file_is_shown_by_what_it_is() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.add_attachment(crate::llm::ContentPart::ImageUrl {
            image_url: crate::llm::ImageUrl {
                url: "data:image/png;base64,AAAA".into(),
                detail: None,
            },
        });
        let rows = attachment_rows(&app, 80);
        let text: String = rows
            .iter()
            .flat_map(|line| line.spans.iter())
            .map(|span| span.content.as_ref())
            .collect();
        assert!(text.contains("image (png)"), "{text}");
    }

    #[test]
    fn the_composer_folds_attachments_past_its_cap() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        for index in 0..MAX_ATTACHMENT_ROWS + 2 {
            app.add_attachment_from(
                crate::llm::ContentPart::ImageUrl {
                    image_url: crate::llm::ImageUrl {
                        url: format!("data:image/png;base64,AAAA{index}"),
                        detail: None,
                    },
                },
                std::path::PathBuf::from(format!("/tmp/{index}.png")),
            );
        }

        assert_eq!(app.attachments.len(), MAX_ATTACHMENT_ROWS + 2);
        assert_eq!(attachment_rows_taken(&app), MAX_ATTACHMENT_ROWS + 1);
        assert_eq!(attachment_rows(&app, 80).len(), MAX_ATTACHMENT_ROWS + 1);
        let last = attachment_rows(&app, 80).pop().unwrap();
        assert!(
            last.spans[0].content.ends_with("2 more"),
            "{}",
            last.spans[0].content
        );
    }

    #[test]
    fn attachments_take_their_rows_from_the_composer_and_not_from_the_screen() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        assert_eq!(composer_content_rows(&app, 80), MIN_INPUT_ROWS);

        for index in 0..2 {
            app.add_attachment_from(
                crate::llm::ContentPart::ImageUrl {
                    image_url: crate::llm::ImageUrl {
                        url: format!("data:image/png;base64,AAAA{index}"),
                        detail: None,
                    },
                },
                std::path::PathBuf::from(format!("/tmp/{index}.png")),
            );
        }
        // Two attachment rows, the blank row that keeps them off the message,
        // and the input's own row.
        assert_eq!(composer_content_rows(&app, 80), 2 + 1 + MIN_INPUT_ROWS);

        // A long message still stops at the composer's cap, since the rows
        // above it take their room from that cap.
        app.input = "a".repeat(2000);
        assert_eq!(composer_content_rows(&app, 10), 2 + 1 + MAX_INPUT_ROWS - 2);
    }

    #[test]
    fn a_long_attachment_name_keeps_its_file_name() {
        let name = "/Users/jayson/Desktop/one/two/three/a-very-long-name.png";
        assert_eq!(shorten_name(name, 200), name);
        assert_eq!(shorten_name(name, 20), "/Users/…ong-name.png");
        assert_eq!(shorten_name(name, 20).chars().count(), 20);
        assert_eq!(shorten_name("ab", 1), "…");
    }

    #[test]
    fn message_position_at_maps_cells_to_absolute_lines() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.scroll = 4;
        let area = Rect {
            x: 0,
            y: 0,
            width: 40,
            height: 24,
        };
        let areas = main_areas(area, &app);
        let message_area = areas[0];
        let inner_y = message_area.y + MESSAGE_TOP_PAD;
        assert_eq!(message_position_at(&app, area, 0, inner_y), Some((4, 0)));
        assert_eq!(
            message_position_at(&app, area, 3, inner_y + 2),
            Some((6, 3))
        );
        assert_eq!(message_position_at(&app, area, 0, message_area.y), None);
        assert_eq!(
            message_position_at(&app, area, 999, inner_y),
            Some((4, usize::from(message_area.width - 1 - 1)))
        );
    }

    #[test]
    fn a_click_on_a_labels_row_answers_with_its_target() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Assistant {
            text: "The turn is [#176 fix(cli,desktop,vscode): name a release by its version, not its tag]\
             (https://github.com/jaysonwu991/oxide/pull/176) \
             and it changed two files."
                .into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        sync_lines(&mut app, 40);

        let text: String = app.lines[0]
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert!(text.contains("#176"), "the label is drawn: {text}");
        assert!(
            !app.transcript_text().contains("github.com"),
            "the target is not part of the text: {}",
            app.transcript_text()
        );

        let start = text[..text.find("#176").expect("the label")]
            .chars()
            .map(char_width)
            .sum::<usize>();
        assert_eq!(link_at(&app, 0, 0), None, "the speaker label is not a link");
        assert_eq!(
            link_at(&app, 0, start + 1).as_deref(),
            Some("https://github.com/jaysonwu991/oxide/pull/176")
        );
    }

    #[test]
    fn two_links_that_read_the_same_open_their_own_targets() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Assistant {
            text: "See [docs](https://example.com/a) and [docs](https://example.com/b).".into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        sync_lines(&mut app, 80);

        let text: String = app.lines[0]
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        let columns: Vec<usize> = text
            .match_indices("docs")
            .map(|(byte, _)| text[..byte].chars().map(char_width).sum::<usize>())
            .collect();
        assert_eq!(columns.len(), 2, "both labels are drawn: {text}");
        assert_eq!(
            link_at(&app, 0, columns[0]).as_deref(),
            Some("https://example.com/a")
        );
        assert_eq!(
            link_at(&app, 0, columns[1]).as_deref(),
            Some("https://example.com/b")
        );
        assert_eq!(
            link_at(&app, 0, columns[1] + 4).as_deref(),
            None,
            "the text after the label is not the link"
        );
    }

    #[test]
    fn links_written_side_by_side_both_answer() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Assistant {
            text: "See [one](https://example.com/1)[two](https://example.com/2) here.".into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        sync_lines(&mut app, 80);

        let text: String = app.lines[0]
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        let at = |needle: &str| {
            text[..text.find(needle).expect("the label")]
                .chars()
                .map(char_width)
                .sum::<usize>()
        };
        assert_eq!(
            link_at(&app, 0, at("one")).as_deref(),
            Some("https://example.com/1")
        );
        assert_eq!(
            link_at(&app, 0, at("two")).as_deref(),
            Some("https://example.com/2")
        );
    }

    #[test]
    fn link_at_maps_a_clicked_column_to_its_url() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.lines = vec![
            Line::from(vec![
                Span::raw("see "),
                Span::styled("https://example.com/path", Style::default().fg(Color::Blue)),
                Span::raw(" now"),
            ]),
            Line::from("[docs](https://example.com)"),
        ];
        // "see " is four columns and the URL is 24, so it spans 4..28.
        assert_eq!(
            link_at(&app, 0, 4).as_deref(),
            Some("https://example.com/path")
        );
        assert_eq!(
            link_at(&app, 0, 27).as_deref(),
            Some("https://example.com/path")
        );
        assert_eq!(link_at(&app, 0, 3), None);
        assert_eq!(link_at(&app, 0, 28), None);
        // A labelled link answers from its label as well as its target.
        assert_eq!(link_at(&app, 1, 0).as_deref(), Some("https://example.com"));
        assert_eq!(link_at(&app, 1, 7).as_deref(), Some("https://example.com"));
    }

    #[test]
    fn link_at_counts_a_wide_character_as_two_cells() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.lines = vec![Line::from(vec![
            Span::raw("日本 "),
            Span::styled("https://example.com", Style::default().fg(Color::Blue)),
        ])];
        // "日本 " is five cells (2 + 2 + 1), so the URL starts at column 5.
        assert_eq!(link_at(&app, 0, 4), None, "the space before the URL");
        assert_eq!(link_at(&app, 0, 5).as_deref(), Some("https://example.com"));
        assert_eq!(link_at(&app, 0, 23).as_deref(), Some("https://example.com"));
        assert_eq!(link_at(&app, 0, 24), None);
    }

    #[test]
    fn chinese_trust_dialog_keeps_the_project_name() {
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;
        let mut app = App::new("model".into(), "/tmp/falcon".into(), Reasoning::Auto);
        app.lang = crate::i18n::Language::ZhCn;
        app.trust = Some(crate::tui::app::TrustState::new("falcon".into(), vec![]));
        let mut terminal = Terminal::new(TestBackend::new(100, 40)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let text: String = buffer
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>()
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect();
        assert!(text.contains("信任项目falcon"));
        assert!(text.contains("不信任项目"));
        assert!(!text.contains("Trustproject"));
    }

    #[test]
    fn long_transcripts_follow_past_the_terminal_coordinate_limit() {
        use ratatui::{backend::TestBackend, Terminal};

        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Info("output\n".repeat(70_000)));
        let mut terminal = Terminal::new(TestBackend::new(80, 10)).unwrap();
        terminal
            .draw(|frame| draw_messages(frame, &mut app, frame.area()))
            .unwrap();
        assert!(app.scroll > usize::from(u16::MAX));
        assert_eq!(app.scroll + usize::from(app.view_height), app.lines.len());
        assert!(jump_to_end_rect(&app, Rect::new(0, 0, 80, 10)).is_none());
    }

    #[test]
    fn short_chat_keeps_following_after_scrolling_up() {
        use ratatui::{backend::TestBackend, Terminal};

        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Info("short".into()));
        let mut terminal = Terminal::new(TestBackend::new(80, 10)).unwrap();
        app.scroll_up(3);
        terminal
            .draw(|frame| draw_messages(frame, &mut app, frame.area()))
            .unwrap();
        assert!(app.auto_scroll);
        app.items.push(ChatItem::Info("output\n".repeat(30)));
        terminal
            .draw(|frame| draw_messages(frame, &mut app, frame.area()))
            .unwrap();
        assert!(app.scroll > 0);
        assert_eq!(app.scroll + usize::from(app.view_height), app.lines.len());
    }

    #[test]
    fn jump_to_end_shows_only_when_scrolled_away() {
        let mut app = App::new("model".into(), "/tmp".into(), Reasoning::Auto);
        app.lines = (0..20)
            .map(|index| Line::from(format!("row {index}")))
            .collect();
        app.view_height = 5;
        let area = Rect::new(0, 0, 40, 10);

        // Following the end: nothing to jump back to.
        app.auto_scroll = true;
        assert!(jump_to_end_rect(&app, area).is_none());

        // Scrolled up with output below: the row is offered, centered.
        app.auto_scroll = false;
        app.scroll = 0;
        let rect = jump_to_end_rect(&app, area).expect("indicator");
        assert_eq!(rect.y, area.bottom() - 1);
        assert_eq!(rect.height, 1);
        assert!(rect.x > area.x);

        app.lang = crate::i18n::Language::ZhCn;
        let label = jump_to_end_label(&app);
        let rect = jump_to_end_rect(&app, area).expect("Chinese indicator");
        assert_eq!(usize::from(rect.width), text_width(&label));
        assert!(usize::from(rect.width) > label.chars().count());
        assert!(jump_to_end_rect(&app, Rect::new(0, 0, rect.width - 1, 10)).is_none());

        // Back at the bottom: it goes away.
        app.scroll = 15;
        assert!(jump_to_end_rect(&app, area).is_none());
    }

    #[test]
    fn styled_spans_truncate_from_the_right() {
        let spans = truncate_spans(vec![Span::raw("left"), Span::raw("-right")], 8);
        let text: String = spans.iter().map(|span| span.content.as_ref()).collect();
        assert_eq!(text.chars().count(), 8);
        assert!(text.ends_with('…'));
    }

    /// A character that does not fit stops the whole read, not only its own
    /// span: a later narrow glyph must not be appended after the wide one it
    /// skipped, which would no longer be a prefix of the input.
    #[test]
    fn truncation_stops_at_the_first_character_that_does_not_fit() {
        let spans = vec![Span::raw("ab"), Span::raw("漢"), Span::raw("c")];
        let truncated = truncate_spans_with(spans, 3, "");
        let text: String = truncated.iter().map(|span| span.content.as_ref()).collect();
        assert_eq!(
            text, "ab",
            "the skipped wide glyph must not expose a later one"
        );
    }

    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate("hello", 10), "hello");
        assert_eq!(truncate("hello", 3), "he…");
        assert_eq!(truncate("hello", 0), "");
        assert_eq!(truncate("héllo", 2), "h…");
    }

    #[test]
    fn path_truncation_keeps_the_distinguishing_tail() {
        assert_eq!(truncate_path("src/main.rs", 20), "src/main.rs");
        let a = truncate_path(
            "libs/shared/landing-page/src/features/topDestinations/index.tsx",
            24,
        );
        let b = truncate_path("libs/shared/landing-page/src/features/hero/index.tsx", 24);
        assert!(a.starts_with('…'), "{a:?}");
        assert!(a.ends_with("index.tsx"), "{a:?}");
        assert_ne!(a, b);
        assert!(a.chars().count() <= 24);
    }

    #[test]
    fn composer_highlights_only_mentions() {
        let theme = crate::theme::Theme::dark();
        let spans = mention_spans("read @src/main.rs and @x", &theme);
        let mentions: Vec<&str> = spans
            .iter()
            .filter(|span| span.style.add_modifier.contains(Modifier::UNDERLINED))
            .map(|span| span.content.as_ref())
            .collect();
        assert_eq!(mentions, vec!["@src/main.rs", "@x"]);
    }

    #[test]
    fn composer_marks_a_spaced_filename_as_one_reference_without_moving_the_caret() {
        let theme = crate::theme::Theme::dark();
        let input = "Use @Packages to Country - Things to do component - Reviewed.xlsx please";
        let spans = mention_spans(input, &theme);
        assert_eq!(
            spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>(),
            input
        );
        let mention = spans
            .iter()
            .find(|span| span.style.add_modifier.contains(Modifier::UNDERLINED))
            .unwrap();
        assert_eq!(
            mention.content,
            "@Packages to Country - Things to do component - Reviewed.xlsx"
        );
        assert_eq!(mention.style.bg, Some(theme.tool_pending_bg));
    }

    #[test]
    fn composer_text_keeps_newlines_and_mentions() {
        let theme = crate::theme::Theme::dark();
        let text = composer_text("read @a\n@b", &theme);
        assert_eq!(text.lines.len(), 2);
        let mentions: Vec<&str> = text
            .lines
            .iter()
            .flat_map(|line| line.spans.iter())
            .filter(|span| span.style.add_modifier.contains(Modifier::UNDERLINED))
            .map(|span| span.content.as_ref())
            .collect();
        assert_eq!(mentions, vec!["@a", "@b"]);
    }

    #[test]
    fn banner_stacks_wordmark_above_info() {
        let info = vec![
            "Build things.".to_string(),
            "1 agent · 0 plugins".to_string(),
        ];
        let mut wide = Vec::new();
        render_banner(80, &info, &mut wide);
        let head: Vec<String> = wide
            .iter()
            .take(BANNER.len())
            .map(|line| line_text(line).trim().to_string())
            .collect();
        let art: Vec<String> = BANNER.iter().map(|art| art.trim().to_string()).collect();
        assert_eq!(head, art);
        let info_text: Vec<String> = wide.iter().skip(BANNER.len() + 1).map(line_text).collect();
        assert_eq!(info_text, vec!["Build things.", "", "1 agent · 0 plugins"]);
        for line in &wide {
            assert!(line_text(line).chars().count() <= 80);
        }

        let mut medium = Vec::new();
        render_banner(60, &info, &mut medium);
        assert!(medium.len() > BANNER.len());
        for line in &medium {
            assert!(line_text(line).chars().count() <= 60);
        }

        let mut narrow = Vec::new();
        render_banner(10, &info, &mut narrow);
        assert_eq!(line_text(&narrow[0]), "Oxide");
        assert!(narrow.len() > 1);
    }

    #[test]
    fn file_tool_args_are_abbreviated() {
        let write = r#"{"path":"src/main.rs","content":"a\nb\nc"}"#;
        assert_eq!(tool_arg_summary("write", write), "src/main.rs · 3 lines");
        let read = r#"{"path":"src/main.rs","offset":10}"#;
        assert_eq!(tool_arg_summary("read", read), "src/main.rs · from line 10");
        assert_eq!(tool_arg_summary("bash", "ls -la"), "ls -la");
    }

    #[test]
    fn display_path_abbreviates_home() {
        if let Some(home) = dirs::home_dir() {
            let home = home.to_string_lossy();
            assert_eq!(display_path(&home), "~");
            assert_eq!(display_path(&format!("{home}/projects/x")), "~/projects/x");
        }
        assert_eq!(display_path("/tmp/other"), "/tmp/other");
    }

    #[test]
    fn wrap_prefers_word_boundaries() {
        assert_eq!(
            segments("the quick brown fox", 9),
            ["the quick", "brown fox"]
        );
        assert_eq!(segments("a".repeat(25).as_str(), 10).len(), 3);
    }

    #[test]
    fn cursor_matches_wrapped_line_breaks() {
        let text = "Replace TopDestinations component with PackagesCards component and move data \
                    fetching inside topDestinations into packagesCards so that PackagesCards can \
                    display the same data for packageHolidaysInCountry/Region page type @topDestinations";
        let (row, column) = input_cursor_position(text, text.len(), 153);
        assert_eq!((row, column), (1, 84));
    }

    #[test]
    fn wrapped_tool_output_is_hanging_indented() {
        let output = "src/main.rs:42: let value = some_long_function_name(argument_one, argument_two, argument_three);";
        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "grep".into(),
                args: r#"{"pattern":"value"}"#.into(),
                output: output.into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            60,
            true,
            &mut lines,
        );
        for line in &lines {
            assert!(
                line_text(line).chars().count() <= 60,
                "{:?}",
                line_text(line)
            );
        }
        let continuations = lines
            .iter()
            .map(line_text)
            .filter(|text| text.starts_with("   ") && !text.trim().is_empty())
            .count();
        assert!(
            continuations >= 1,
            "expected a hanging-indented continuation"
        );
    }

    #[test]
    fn listing_aligns_status_columns_and_wraps_details() {
        let theme = crate::theme::Theme::dark();
        let rows = vec![
            ListRow::new("atlassian")
                .status("Connected", Tone::Success)
                .detail("remote: https://mcp.atlassian.com/v2/mcp"),
            ListRow::new("a-very-long-server-name")
                .status("Needs Auth", Tone::Warning)
                .detail("remote: https://mcp.example.com/mcp"),
            ListRow::new("local")
                .status("Disabled", Tone::Dim)
                .note("local: npx some-server --with-a-fairly-long-argument-list"),
        ];

        let mut wide_rows = Rows::default();
        render_listing("MCP servers (3)", &rows, 120, &theme, &mut wide_rows);
        let wide = wide_rows.lines;
        assert_eq!(line_text(&wide[0]), "· MCP servers (3)");
        assert_eq!(wide[0].spans.last().unwrap().style.fg, Some(theme.info));
        let connected = wide
            .iter()
            .find(|line| line_text(line).contains("Connected"))
            .expect("connected row");
        let needs_auth = wide
            .iter()
            .find(|line| line_text(line).contains("Needs Auth"))
            .expect("needs-auth row");
        assert_eq!(
            line_text(connected).find("Connected"),
            line_text(needs_auth).find("Needs Auth")
        );
        let tone_of = |needle: &str| {
            wide.iter()
                .flat_map(|line| line.spans.iter())
                .find(|span| span.content.trim() == needle)
                .map(|span| span.style.fg)
                .unwrap()
        };
        assert_eq!(tone_of("Connected"), Some(theme.success));
        assert_eq!(tone_of("Needs Auth"), Some(theme.tool));
        assert_eq!(tone_of("Disabled"), Some(theme.dim));

        let mut narrow_rows = Rows::default();
        render_listing("MCP servers (3)", &rows, 48, &theme, &mut narrow_rows);
        let narrow = narrow_rows.lines;
        for line in &narrow {
            assert!(
                line_text(line).chars().count() <= 48,
                "{:?}",
                line_text(line)
            );
        }
        assert!(
            narrow.iter().any(|line| {
                let text = line_text(line);
                text.starts_with("    ") && !text.trim().is_empty()
            }),
            "expected a hanging-indented note"
        );
    }

    #[test]
    fn translated_listing_uses_display_cells_for_details_and_padding() {
        let theme = crate::theme::Theme::dark();
        let detail = "remote: https://mcp.context7.com/mcp/oauth";
        let rows = [ListRow::new("context7")
            .status("已连接", Tone::Success)
            .detail(detail)];
        let mut narrow = Rows::default();
        render_listing("MCP 服务器（1）", &rows, 60, &theme, &mut narrow);
        let text: Vec<_> = narrow.lines.iter().map(line_text).collect();
        assert!(text.iter().all(|line| text_width(line) <= 60), "{text:?}");
        assert!(
            text.iter().any(|line| line == &format!("    {detail}")),
            "detail should wrap intact: {text:?}"
        );
        assert!(!text
            .iter()
            .any(|line| line.contains("已连接") && line.contains("remote:")));

        let rows = [
            ListRow::new("中文服务器")
                .status("已连接", Tone::Success)
                .detail(detail),
            ListRow::new("context7")
                .status("Needs Auth", Tone::Warning)
                .detail(detail),
        ];
        let mut wide = Rows::default();
        render_listing("MCP 服务器（2）", &rows, 100, &theme, &mut wide);
        let text: Vec<_> = wide.lines.iter().map(line_text).collect();
        let first = text.iter().find(|line| line.contains("已连接")).unwrap();
        let second = text
            .iter()
            .find(|line| line.contains("Needs Auth"))
            .unwrap();
        assert_eq!(
            text_width(&first[..first.find("已连接").unwrap()]),
            text_width(&second[..second.find("Needs Auth").unwrap()])
        );
        assert_eq!(
            text_width(&first[..first.find("remote:").unwrap()]),
            text_width(&second[..second.find("remote:").unwrap()])
        );
        assert!(text.iter().all(|line| text_width(line) <= 100));
    }

    #[test]
    fn compact_json_tool_output_is_pretty_printed() {
        let json = r#"{"id":4056548378,"path":"a/b.java","position":38}"#;
        let pretty = readable_output(json);
        assert!(pretty.contains("{\n  \"id\": 4056548378,"), "{pretty}");
        assert!(pretty.contains("\n  \"path\": \"a/b.java\","), "{pretty}");

        assert_eq!(readable_output("plain text"), "plain text");
        assert_eq!(readable_output("{not json}"), "{not json}");
    }

    #[test]
    fn streaming_thinking_block_shows_its_body_italic() {
        let theme = crate::theme::Theme::dark();
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Thinking {
                text: "because the file moved".into(),
                millis: None,
            },
            80,
            true,
            true,
            &theme,
            None,
            &mut lines,
        );
        assert_eq!(line_text(&lines[0]), "✦ Thinking");
        assert_eq!(line_text(&lines[1]), "  because the file moved");
        assert_eq!(lines[0].spans[1].style.fg, Some(theme.thinking_text));
        assert!(lines[1]
            .spans
            .iter()
            .any(|span| span.style.add_modifier.contains(Modifier::ITALIC)));
    }

    #[test]
    fn draws_a_thinking_block_in_the_language_the_run_was_given() {
        // The transcript reads a word from the catalog when the panel is drawn
        // in another language, while the default run keeps the English it was
        // authored in (held by the tests around this one).
        let mut rows = Rows::default();
        render_item_themed(
            &ChatItem::Thinking {
                text: "checking the file".into(),
                millis: None,
            },
            80,
            false,
            true,
            &crate::theme::Theme::dark(),
            crate::i18n::Language::ZhCn,
            None,
            &mut rows,
        );
        assert_eq!(line_text(&rows.lines[0]), "✦ 思考中");

        let mut rows = Rows::default();
        render_item_themed(
            &ChatItem::Thinking {
                text: "checking the file".into(),
                millis: Some(2400),
            },
            80,
            false,
            true,
            &crate::theme::Theme::dark(),
            crate::i18n::Language::ZhCn,
            None,
            &mut rows,
        );
        assert_eq!(line_text(&rows.lines[0]), "✦ 思考了 2.4s");
    }

    #[test]
    fn finished_thinking_block_shows_a_duration() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Thinking {
                text: "reasoning".into(),
                millis: Some(2400),
            },
            80,
            true,
            &mut lines,
        );
        assert_eq!(line_text(&lines[0]), "✦ Thought for 2.4s");
    }

    #[test]
    fn hidden_thinking_block_collapses_to_a_hint() {
        let theme = crate::theme::Theme::dark();
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Thinking {
                text: "because the file moved".into(),
                millis: Some(1500),
            },
            80,
            true,
            false,
            &theme,
            None,
            &mut lines,
        );
        assert_eq!(lines.len(), 1);
        assert_eq!(
            line_text(&lines[0]),
            "✦ Thought for 1.5s · Ctrl+T to expand"
        );
    }

    #[test]
    fn empty_thinking_block_renders_only_its_label() {
        let theme = crate::theme::Theme::dark();
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Thinking {
                text: "  ".into(),
                millis: None,
            },
            80,
            true,
            true,
            &theme,
            None,
            &mut lines,
        );
        assert_eq!(lines.len(), 1);
        assert_eq!(line_text(&lines[0]), "✦ Thinking");
    }

    #[test]
    fn thinking_body_wraps_within_the_width() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Thinking {
                text: "a long stretch of reasoning that must wrap onto several narrow lines".into(),
                millis: None,
            },
            30,
            true,
            &mut lines,
        );
        for line in &lines {
            assert!(
                line_text(line).chars().count() <= 30,
                "{:?}",
                line_text(line)
            );
        }
        assert!(lines.len() > 2);
    }

    fn line_text(line: &Line) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    /// The first non-empty row of a tool panel, stripped of background-fill
    /// padding. Tool headers now live inside the panel, not above it.
    fn panel_line(lines: &[Line]) -> String {
        lines
            .iter()
            .map(line_text)
            .find(|text| !text.trim().is_empty())
            .unwrap_or_default()
            .trim()
            .to_string()
    }

    /// A panel's visible rows joined, ignoring background-fill padding rows.
    fn panel_text(lines: &[Line]) -> String {
        lines
            .iter()
            .map(line_text)
            .filter(|text| !text.trim().is_empty())
            .map(|text| text.trim().to_string())
            .collect::<Vec<_>>()
            .join("")
    }

    #[test]
    fn file_tools_render_concise_actions() {
        let args = r#"{"path":"src/main.rs"}"#;

        let mut lines = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "read".into(),
                args: args.into(),
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Read src/main.rs");

        let mut lines = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "write".into(),
                args: args.into(),
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Edit src/main.rs");

        let long_read = (1..=20)
            .map(|index| format!("{index:>6}\tline {index}"))
            .collect::<Vec<_>>()
            .join("\n");
        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "read".into(),
                args: args.into(),
                output: long_read,
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        let text = panel_text(&lines);
        assert!(text.starts_with("→ Read src/main.rs"));
        assert!(text.contains("line 1"), "{text}");
        assert!(!text.contains("line 11"), "{text}");
        assert!(text.contains("Ctrl+O to expand"), "{text}");

        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "read".into(),
                args: args.into(),
                output: "     1\tfn main() {}".into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            true,
            &mut lines,
        );
        assert!(panel_text(&lines).starts_with("→ Read src/main.rs"));
        assert!(panel_text(&lines).contains("fn main() {}"));

        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "write".into(),
                args: args.into(),
                output: "wrote 12 bytes to /x".into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Edited src/main.rs");

        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "edit".into(),
                args: args.into(),
                output: "edit requires at least one replacement in `edits`".into(),
                is_error: true,
                diff: None,
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        let text = panel_text(&lines);
        assert!(text.starts_with("→ Edit failed src/main.rs"), "{text}");
        assert!(text.contains("requires at least one replacement"), "{text}");
        assert!(!text.contains("error:"), "{text}");
    }

    #[test]
    fn speaker_marks_render_inline_with_message_text() {
        let mut lines = Vec::new();
        render_item(&ChatItem::User("hello there".into()), 80, false, &mut lines);
        assert_eq!(line_text(&lines[0]), "❯ hello there");

        let mut lines = Vec::new();
        render_item(
            &ChatItem::Assistant {
                text: "here is the answer".into(),
                phase: crate::agent::MessagePhase::FinalAnswer,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(line_text(&lines[0]), "◆ here is the answer");

        let mut lines = Vec::new();
        render_item(
            &ChatItem::Assistant {
                text: "I’ll inspect the files first.".into(),
                phase: crate::agent::MessagePhase::Commentary,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(line_text(&lines[0]), "I’ll inspect the files first.");
    }

    #[test]
    fn assistant_messages_render_markdown_blocks() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Assistant {
                text: "## Summary\n\n- **bold** item\n\n```\nsome code\n```".into(),
                phase: crate::agent::MessagePhase::FinalAnswer,
            },
            60,
            false,
            &mut lines,
        );
        let text: Vec<String> = lines.iter().map(line_text).collect();
        assert_eq!(text[0], "◆ Summary");
        assert!(text.iter().any(|line| line.contains("• bold item")));
        assert!(text.iter().any(|line| line.contains("some code")));
        for line in &text {
            assert!(line.chars().count() <= 60, "{line:?}");
        }
    }

    #[test]
    fn compaction_expanded_renders_summary_and_files() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Compaction {
                summary: "Ship the release".into(),
                summarized: 12,
                tokens_before: 48_000,
                read_files: vec!["src/a.rs".into()],
                modified_files: vec!["src/b.rs".into()],
            },
            80,
            true,
            &mut lines,
        );
        let text: String = lines.iter().map(line_text).collect::<Vec<_>>().join("\n");
        assert!(text.contains("[compaction]"));
        assert!(text.contains("Compacted 12 messages"));
        assert!(text.contains("48.0k"));
        assert!(text.contains("Ship the release"));
        assert!(text.contains("read: src/a.rs"));
        assert!(text.contains("modified: src/b.rs"));
    }

    #[test]
    fn compaction_collapsed_folds_the_checkpoint_away() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Compaction {
                summary: "Ship the release".into(),
                summarized: 12,
                tokens_before: 48_000,
                read_files: vec!["src/a.rs".into()],
                modified_files: vec!["src/b.rs".into()],
            },
            80,
            false,
            &mut lines,
        );
        let text: String = lines.iter().map(line_text).collect::<Vec<_>>().join("\n");
        assert!(text.contains("[compaction]"), "{text}");
        assert!(text.contains("Ctrl+O to expand"), "{text}");
        assert!(!text.contains("Ship the release"), "{text}");
    }

    #[test]
    fn branch_expands_to_its_summary() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Branch {
                summary: "Explored another approach".into(),
            },
            80,
            true,
            &mut lines,
        );
        let text: String = lines.iter().map(line_text).collect::<Vec<_>>().join("\n");
        assert!(text.contains("[branch]"), "{text}");
        assert!(text.contains("Branch summary"), "{text}");
        assert!(text.contains("Explored another approach"), "{text}");

        let mut folded = Vec::new();
        render_item(
            &ChatItem::Branch {
                summary: "Explored another approach".into(),
            },
            80,
            false,
            &mut folded,
        );
        let folded: String = folded.iter().map(line_text).collect::<Vec<_>>().join("\n");
        assert!(folded.contains("Ctrl+O to expand"), "{folded}");
        assert!(!folded.contains("Explored another approach"), "{folded}");
    }

    #[test]
    fn bash_renders_command_and_result() {
        let args = r#"{"command":"cargo   test\n--all"}"#;

        let mut lines = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "bash".into(),
                args: args.into(),
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Run cargo test --all");

        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "bash".into(),
                args: args.into(),
                output: "ok\n[exit: 0]".into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Ran cargo test --all · exit 0");
        assert_eq!(lines.len(), 5);
        assert_eq!(
            lines[1].spans[1].style.fg,
            Some(crate::theme::Theme::dark().success)
        );

        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "bash".into(),
                args: args.into(),
                output: "boom\n[exit: 1]".into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Run failed cargo test --all · exit 1");
        assert_eq!(
            lines[1].spans[1].style.fg,
            Some(crate::theme::Theme::dark().error)
        );
    }

    #[test]
    fn long_bash_command_wraps_to_show_full_text() {
        let command = format!("echo {}", "a".repeat(80));
        let args = format!(r#"{{"command":"{command}"}}"#);

        let mut lines = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "bash".into(),
                args,
            },
            40,
            false,
            &mut lines,
        );
        assert!(lines.len() > 1);
        for line in &lines {
            assert!(line_text(line).chars().count() <= 40, "{line:?}");
        }
        let text = panel_text(&lines);
        assert!(text.starts_with("→ Run echo"));
        assert_eq!(text.matches('a').count(), 80);
    }

    #[test]
    fn long_bash_action_hangs_indented() {
        let command = format!("echo {}", "a".repeat(80));
        let args = format!(r#"{{"command":"{command}"}}"#);
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "bash".into(),
                args,
            },
            40,
            false,
            &mut lines,
        );
        let rows: Vec<String> = lines.iter().map(line_text).collect();
        for row in &rows {
            assert!(row.chars().count() <= 40, "{row:?}");
        }
        // One panel leading space plus the six-column `→ Run ` prefix.
        assert!(
            rows.iter().any(|row| row.starts_with("       a")),
            "expected a hanging-indented continuation: {rows:?}"
        );
    }

    #[test]
    fn generic_tool_wraps_arguments() {
        let args = format!(r#"{{"pattern":"{}"}}"#, "x".repeat(60));
        let mut lines = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "grep".into(),
                args,
            },
            30,
            false,
            &mut lines,
        );
        assert!(lines.len() > 1);
        for line in &lines {
            assert!(line_text(line).chars().count() <= 30, "{line:?}");
        }
        let text = panel_text(&lines);
        assert!(text.starts_with("⚙ grep"));
        assert_eq!(text.matches('x').count(), 60);
    }

    #[test]
    fn successful_shell_previews_keep_results_ahead_of_dependency_warnings() {
        let output = "POST http://service/v1/copy\nCreated: 6\nFailed: 0\n[stderr]\nRequestsDependencyWarning: dependency mismatch\n  warnings.warn(\n[exit: 0]";
        let mut rows = Vec::new();
        render_item(
            &ChatItem::ToolProgress {
                name: "bash".into(),
                output: output.into(),
            },
            100,
            false,
            &mut rows,
        );
        let text = panel_text(&rows);
        assert!(text.contains("Created: 6"), "{text}");
        assert!(!text.contains("RequestsDependencyWarning"), "{text}");
        let mut expanded = Vec::new();
        render_item(
            &ChatItem::ToolProgress {
                name: "bash".into(),
                output: output.into(),
            },
            100,
            true,
            &mut expanded,
        );
        assert!(panel_text(&expanded).contains("RequestsDependencyWarning"));
        let logged_error = output.replace("  warnings.warn(", "ERROR:root:submission failed");
        let mut failed = Vec::new();
        render_item(
            &ChatItem::ToolProgress {
                name: "bash".into(),
                output: logged_error,
            },
            100,
            false,
            &mut failed,
        );
        assert!(panel_text(&failed).contains("ERROR:root:submission failed"));
    }

    #[test]
    fn tool_output_preview_budget_depends_on_the_tool() {
        let output = (0..25)
            .map(|index| format!("row-{index:02}"))
            .collect::<Vec<_>>()
            .join("\n");

        // Shell output previews its tail, where the result and any error land,
        // with Pi's own hint above it naming the lines it dropped.
        let mut bash = Vec::new();
        render_item(
            &ChatItem::ToolProgress {
                name: "bash".into(),
                output: output.clone(),
            },
            80,
            false,
            &mut bash,
        );
        let text = panel_text(&bash);
        assert!(!text.contains("row-00"), "{text}");
        assert!(!text.contains("row-19"), "{text}");
        assert!(text.contains("row-20"), "{text}");
        assert!(text.contains("row-24"), "{text}");
        assert!(
            text.contains("... (20 earlier lines, Ctrl+O to expand)"),
            "{text}"
        );

        // Searches preview the first lines, with a larger budget than a shell.
        let mut grep = Vec::new();
        render_item(
            &ChatItem::ToolProgress {
                name: "grep".into(),
                output: output.clone(),
            },
            80,
            false,
            &mut grep,
        );
        let text = panel_text(&grep);
        assert!(text.contains("row-00"), "{text}");
        assert!(text.contains("row-14"), "{text}");
        assert!(!text.contains("row-15"), "{text}");
        assert!(
            text.contains("... (10 more lines, Ctrl+O to expand)"),
            "{text}"
        );

        let mut expanded = Vec::new();
        render_item(
            &ChatItem::ToolProgress {
                name: "bash".into(),
                output,
            },
            80,
            true,
            &mut expanded,
        );
        let text = panel_text(&expanded);
        assert!(text.contains("row-00"), "{text}");
        assert!(text.contains("row-24"), "{text}");
        assert!(!text.contains("Ctrl+O to expand"), "{text}");
    }

    #[test]
    fn an_edit_panel_restates_neither_the_path_nor_the_count() {
        // Pi keeps `Successfully replaced N block(s) in {path}.` as the tool
        // result and drops it at the renderer instead
        // (`renderers/edit.ts::formatEditResult` returns nothing on success),
        // since the header already names the file and the diff shows the change.
        let diff = DiffPreview {
            path: "AGENTS.md".into(),
            text: "   1   1  a\n-  2      b\n+      2  B".into(),
        };
        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "edit".into(),
                args: r#"{"path":"AGENTS.md"}"#.into(),
                output: "Successfully replaced 1 block(s) in AGENTS.md.".into(),
                is_error: false,
                diff: Some(diff),
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Edited AGENTS.md");
        let rendered: Vec<String> = lines.iter().map(line_text).collect();
        assert!(
            !rendered
                .iter()
                .any(|line| line.contains("block(s)") || line.contains("Successfully")),
            "{rendered:?}"
        );
    }

    #[test]
    fn a_search_without_hits_reports_one_short_line() {
        // The model/session retain Pi's non-empty sentinel, while the reader
        // gets the distinct pattern, count and timing in one compact row.
        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "grep".into(),
                args: r#"{"pattern":"nowhere"}"#.into(),
                output: crate::tools::NO_MATCHES.into(),
                is_error: false,
                diff: None,
                millis: 569,
            },
            80,
            false,
            &mut lines,
        );
        let rendered: Vec<String> = lines.iter().map(line_text).collect();
        assert_eq!(panel_line(&lines), "→ grep \"nowhere\" · 0 matches · 569ms");
        assert_eq!(
            rendered
                .iter()
                .filter(|line| !line.trim().is_empty())
                .count(),
            1
        );
        assert!(!rendered
            .iter()
            .any(|line| line.contains("No matches found")));
    }

    #[test]
    fn edit_result_renders_colored_diff() {
        let diff = DiffPreview {
            path: "src/main.rs".into(),
            text: "   1   1  a\n-  2      b\n+      2  B".into(),
        };
        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "write".into(),
                args: r#"{"path":"src/main.rs"}"#.into(),
                output: "wrote 12 bytes to /x".into(),
                is_error: false,
                diff: Some(diff),
                millis: 0,
            },
            80,
            false,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Edited src/main.rs");
        assert_eq!(
            lines[1].spans[0].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
        assert_eq!(
            lines[3].spans[1].style.fg,
            Some(crate::theme::Theme::dark().info)
        );
        assert_eq!(
            lines[4].spans[1].style.fg,
            Some(crate::theme::Theme::dark().error)
        );
        assert_eq!(
            lines[5].spans[1].style.fg,
            Some(crate::theme::Theme::dark().success)
        );
        assert_eq!(
            lines[6].spans[0].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
    }

    #[test]
    fn tool_body_renders_as_a_background_panel() {
        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "bash".into(),
                args: r#"{"command":"echo hi"}"#.into(),
                output: "hi\n[exit: 0]".into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            true,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Ran echo hi · exit 0");
        assert_eq!(
            lines[1].spans[0].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
        assert_eq!(lines[3].spans[1].content.as_ref(), "hi");
        assert_eq!(
            lines[4].spans[0].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
        for line in &lines {
            assert!(
                line_text(line).chars().count() <= 80,
                "{:?}",
                line_text(line)
            );
        }

        let mut lines = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "grep".into(),
                args: r#"{"pattern":"x"}"#.into(),
                output: "match".into(),
                is_error: false,
                diff: None,
                millis: 0,
            },
            80,
            true,
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "↳ grep");
        assert_eq!(
            lines[1].spans[0].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
        assert!(line_text(&lines[2]).trim().is_empty());
        assert_eq!(lines[3].spans[1].content.as_ref(), "match");
        assert_eq!(
            lines[4].spans[0].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
    }

    #[test]
    fn panel_backgrounds_stay_on_their_text_rows() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::ToolResult {
            name: "grep".into(),
            args: r#"{"pattern":"x"}"#.into(),
            output: "match".into(),
            is_error: false,
            diff: None,
            millis: 0,
        });
        let mut terminal = Terminal::new(TestBackend::new(60, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let bg = Some(crate::theme::Theme::dark().tool_success_bg);

        // Without the phantom wrapping row, the header and body sit two rows
        // apart and both carry the panel background on the same row.
        let header = row_of(buffer, "↳ grep").expect("header row");
        let body = row_of(buffer, "match").expect("body row");
        assert_eq!(body, header + 2);
        assert_eq!(buffer[(1, header)].style().bg, bg);
        assert_eq!(buffer[(1, body)].style().bg, bg);
    }

    #[test]
    fn tool_panels_fit_terminal_cells_and_leave_the_edge_unpainted() {
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new(
            "model".into(),
            "/tmp/project".into(),
            crate::config::Reasoning::Auto,
        );
        app.items.push(ChatItem::ToolResult {
            name: "bash".into(),
            args: r#"{"command":"ps aux | rg rust-analyzer"}"#.into(),
            output: format!("{}\n{}\n[exit: 0]", "/Users/dev/.rustup/toolchains/stable-aarch64-apple-darwin/libexec/rust-analyzer-proc-macro-srv".repeat(2), "项目/测试/e\u{301}".repeat(20)),
            is_error: false,
            diff: None,
            millis: 0,
        });
        for width in [80, 40, 100] {
            let mut terminal = Terminal::new(TestBackend::new(width, 24)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            for line in &app.lines {
                assert!(
                    line.width() <= usize::from(width - 1),
                    "row overflows: {:?}",
                    line_text(line)
                );
            }
            let area = main_areas(Rect::new(0, 0, width, 24), &app)[0];
            for y in area.y..area.bottom() {
                let edge = &terminal.backend().buffer()[(width - 1, y)];
                assert_eq!(edge.symbol(), " ");
                assert_eq!(
                    edge.bg,
                    Color::Reset,
                    "panel background reached the edge at {width}x{y}"
                );
            }
        }
    }

    #[test]
    fn every_transcript_cell_is_repainted() {
        use ratatui::backend::TestBackend;
        use ratatui::buffer::Buffer;
        use ratatui::Terminal;

        let mut app = App::new(
            "deepseek-flash".into(),
            "/tmp/project".into(),
            crate::config::Reasoning::Auto,
        );
        app.items.push(ChatItem::Thinking {
            text: "first thought\nsecond thought".into(),
            millis: Some(1200),
        });
        app.items.push(ChatItem::Assistant {
            text: "a reply that mentions 9 and 2".into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        let whole = Rect::new(0, 0, 80, 24);
        let messages = main_areas(whole, &app)[0];

        let mut terminal = Terminal::new(TestBackend::new(whole.width, whole.height)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();

        // The terminal applies only the cells ratatui emits, and ratatui emits
        // only the cells whose style changed, so a glyph left in a pane column
        // the frame never painted - a stray cell from a reflow on resize, an
        // overlay drawn outside the frame - outlived every repaint. The diff
        // against an empty screen is what a first frame (or a resize's clear)
        // hands the terminal, so every cell of the transcript, edge columns and
        // blank rows included, has to appear in it.
        let updates = Buffer::empty(whole).diff(terminal.backend().buffer());
        for y in messages.y..messages.bottom() {
            // The right column is the scrollbar's lane, so it stays blank; the
            // left column is the text's own, so it only has to be repainted.
            let left = messages.x;
            let right = messages.right() - 1;
            assert!(
                updates.iter().any(|(cx, cy, _)| *cx == left && *cy == y),
                "({left},{y}) is never repainted"
            );
            let cell = &terminal.backend().buffer()[(right, y)];
            assert_eq!(cell.symbol(), " ", "({right},{y}) must stay blank");
            assert!(
                updates.iter().any(|(cx, cy, _)| *cx == right && *cy == y),
                "({right},{y}) is never repainted"
            );
        }
    }

    #[test]
    fn bash_call_and_result_show_timeout_and_duration() {
        let args = r#"{"command":"cargo test","timeout":420000}"#;
        let mut call = Vec::new();
        render_item(
            &ChatItem::Tool {
                name: "bash".into(),
                args: args.into(),
            },
            80,
            false,
            &mut call,
        );
        assert_eq!(panel_line(&call), "→ Run cargo test (timeout 420s)");

        let mut result = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "bash".into(),
                args: args.into(),
                output: "ok\n[exit: 0]".into(),
                is_error: false,
                diff: None,
                millis: 1234,
            },
            80,
            true,
            &mut result,
        );
        assert_eq!(
            panel_line(&result),
            "→ Ran cargo test (timeout 420s) · exit 0"
        );
        assert!(
            result
                .iter()
                .any(|line| line_text(line).contains("Took 1.2s")),
            "{:?}",
            result.iter().map(line_text).collect::<Vec<_>>()
        );
        let took = result
            .iter()
            .find(|line| line_text(line).contains("Took 1.2s"))
            .expect("Took line");
        assert_eq!(
            took.spans[1].style.bg,
            Some(crate::theme::Theme::dark().tool_success_bg)
        );
    }

    #[test]
    fn slow_non_shell_tools_report_a_duration() {
        let mut slow = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "grep".into(),
                args: r#"{"pattern":"x"}"#.into(),
                output: "src/main.rs:1:x".into(),
                is_error: false,
                diff: None,
                millis: 900,
            },
            80,
            true,
            &mut slow,
        );
        assert!(
            slow.iter()
                .any(|line| line_text(line).contains("Took 900ms")),
            "{:?}",
            slow.iter().map(line_text).collect::<Vec<_>>()
        );

        let mut fast = Vec::new();
        render_item(
            &ChatItem::ToolResult {
                name: "grep".into(),
                args: r#"{"pattern":"x"}"#.into(),
                output: "src/main.rs:1:x".into(),
                is_error: false,
                diff: None,
                millis: 40,
            },
            80,
            true,
            &mut fast,
        );
        assert!(
            !fast.iter().any(|line| line_text(line).contains("Took")),
            "{:?}",
            fast.iter().map(line_text).collect::<Vec<_>>()
        );
    }

    #[test]
    fn formats_tool_durations() {
        assert_eq!(format_duration(0), "0ms");
        assert_eq!(format_duration(420), "420ms");
        assert_eq!(format_duration(1200), "1.2s");
        assert_eq!(format_duration(12000), "12s");
    }

    fn running<'a>(name: &'a str, millis: u64) -> Running<'a> {
        Running {
            name,
            elapsed: std::time::Duration::from_millis(millis),
            subagent: None,
        }
    }

    #[test]
    fn running_task_shows_elapsed_and_the_subagent_activity() {
        let theme = crate::theme::Theme::dark();
        let state = SubagentState {
            agent: "rust-reviewer".into(),
            tool: "grep".into(),
            args: r#"{"pattern":"fn resolve_tool"}"#.into(),
            tools: 7,
        };
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Tool {
                name: "task".into(),
                args: r#"{"prompt":"review the diff","subagent_type":"rust-reviewer"}"#.into(),
            },
            100,
            false,
            true,
            &theme,
            Some(Running {
                name: "task",
                elapsed: std::time::Duration::from_millis(42_000),
                subagent: Some(&state),
            }),
            &mut lines,
        );
        let text: Vec<String> = lines.iter().map(line_text).collect();
        assert!(
            text.iter().any(|line| line.contains("Elapsed 42s")),
            "{text:?}"
        );
        let activity = text
            .iter()
            .find(|line| line.contains('↳'))
            .unwrap_or_else(|| panic!("no activity line in {text:?}"));
        assert!(activity.contains("rust-reviewer"), "{activity}");
        assert!(activity.contains("fn resolve_tool"), "{activity}");
        assert!(activity.contains("7 call(s)"), "{activity}");
    }

    #[test]
    fn expanded_tool_ticks_reuse_finished_panels() {
        let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
        app.toggle_tool_output();
        app.items.push(ChatItem::ToolResult {
            name: "read".into(),
            args: "{}".into(),
            output: "finished".into(),
            is_error: false,
            diff: None,
            millis: 3,
        });
        app.items.push(ChatItem::Tool {
            name: "bash".into(),
            args: "{}".into(),
        });
        app.items.push(ChatItem::ToolProgress {
            name: "bash".into(),
            output: "working".into(),
        });
        sync_lines(&mut app, 80);
        app.lines[0] = Line::from("cached");
        app.mark_render_dirty(2);
        sync_lines(&mut app, 80);
        assert_eq!(line_text(&app.lines[0]), "cached");
        assert_eq!(app.line_offsets.len(), 3);
    }

    #[test]
    fn the_running_tool_panel_ticks_its_elapsed() {
        let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::Tool {
            name: "task".into(),
            args: r#"{"prompt":"review","subagent_type":"rust-reviewer"}"#.into(),
        });
        app.running_tool = Some(("task".into(), std::time::Instant::now()));
        sync_lines(&mut app, 100);
        assert!(
            panel_line(&app.lines).contains("Elapsed 0ms"),
            "{:?}",
            panel_line(&app.lines)
        );

        // What the 500ms ticker does: age the start time, mark the panel dirty,
        // and re-render it.
        let started = std::time::Instant::now() - std::time::Duration::from_secs(3);
        app.running_tool = Some(("task".into(), started));
        app.mark_running_tool_dirty();
        sync_lines(&mut app, 100);
        assert!(
            panel_line(&app.lines).contains("Elapsed 3s"),
            "{:?}",
            panel_line(&app.lines)
        );
    }

    #[test]
    fn a_status_tip_renders_dim_without_a_bullet() {
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Status("copied 12 chars".into()),
            80,
            false,
            true,
            &crate::theme::Theme::dark(),
            None,
            &mut lines,
        );
        assert_eq!(lines.len(), 1);
        assert_eq!(line_text(&lines[0]), "copied 12 chars");
        let style = lines[0].spans[0].style;
        assert!(style.add_modifier.contains(Modifier::DIM));
    }

    #[test]
    fn an_update_notice_names_the_release_the_command_and_the_changelog() {
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Update {
                version: "0.34.0".into(),
                command: "oxide update".into(),
                url: "https://github.com/acme/oxide/releases/tag/v0.34.0".into(),
            },
            60,
            false,
            true,
            &crate::theme::Theme::dark(),
            None,
            &mut lines,
        );
        let text: Vec<String> = lines.iter().map(line_text).collect();
        assert_eq!(text[0], "─".repeat(60));
        assert_eq!(text[1], "Update Available");
        assert_eq!(
            text[2],
            "New version 0.34.0 is available. Run `oxide update`"
        );
        // A URL is one word: it moves to its own line rather than being cut.
        assert_eq!(text[3], "Changelog:");
        assert_eq!(
            text[4],
            "https://github.com/acme/oxide/releases/tag/v0.34.0"
        );
        assert_eq!(text[5], "─".repeat(60));
        assert_eq!(text.len(), 6);
    }

    #[test]
    fn queued_messages_show_above_the_composer_with_the_dequeue_key() {
        let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
        app.busy = true;
        app.busy_since = Some(std::time::Instant::now());
        app.status = "thinking...".into();
        app.steering
            .push(crate::llm::Message::user("change course"));
        app.follow_ups
            .push(crate::llm::Message::user("one more thing"));

        let mut terminal =
            ratatui::Terminal::new(ratatui::backend::TestBackend::new(120, 14)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let rows: Vec<String> = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<Vec<_>>()
            .chunks(120)
            .map(|row| row.concat())
            .collect();
        let text = rows.join("\n");
        assert!(text.contains("Steering: change course"), "{text}");
        assert!(text.contains("Follow-up: one more thing"), "{text}");
        let hint = rows
            .iter()
            .find(|row| row.contains("queued messages"))
            .expect("a dequeue hint row");
        assert!(hint.contains(crate::tui::dequeue_key_label()), "{hint}");
    }

    #[test]
    fn a_long_queue_folds_the_pending_area() {
        let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
        app.busy = true;
        for index in 0..20 {
            app.steering
                .push(crate::llm::Message::user(format!("steer {index}")));
        }
        // The area is capped, so a long queue cannot push the transcript and
        // composer off a short terminal.
        assert_eq!(pending_message_rows(&app), MAX_PENDING_ROWS);

        let mut terminal =
            ratatui::Terminal::new(ratatui::backend::TestBackend::new(120, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let text: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(text.contains("more queued messages"), "{text}");
        assert!(text.contains("to edit all queued messages"), "{text}");
    }

    #[test]
    fn a_finished_tool_has_no_elapsed_or_activity() {
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Tool {
                name: "task".into(),
                args: r#"{"prompt":"x","subagent_type":"rust-reviewer"}"#.into(),
            },
            100,
            false,
            true,
            &crate::theme::Theme::dark(),
            None,
            &mut lines,
        );
        let text: Vec<String> = lines.iter().map(line_text).collect();
        assert!(
            !text.iter().any(|line| line.contains("Elapsed")),
            "{text:?}"
        );
        assert!(!text.iter().any(|line| line.contains('↳')), "{text:?}");
    }

    #[test]
    fn running_bash_shows_live_elapsed() {
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Tool {
                name: "bash".into(),
                args: r#"{"command":"sleep 30"}"#.into(),
            },
            80,
            false,
            true,
            &crate::theme::Theme::dark(),
            Some(running("bash", 2400)),
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Run sleep 30 · Elapsed 2.4s");

        // A different tool's elapsed must not leak onto this call.
        let mut lines = Vec::new();
        item_lines(
            &ChatItem::Tool {
                name: "bash".into(),
                args: r#"{"command":"ls"}"#.into(),
            },
            80,
            false,
            true,
            &crate::theme::Theme::dark(),
            Some(running("grep", 2400)),
            &mut lines,
        );
        assert_eq!(panel_line(&lines), "→ Run ls");
    }

    fn row_of(buffer: &ratatui::buffer::Buffer, needle: &str) -> Option<u16> {
        (0..buffer.area.height).find(|y| {
            let row: String = (0..buffer.area.width)
                .map(|x| buffer[(x, *y)].symbol())
                .collect();
            row.contains(needle)
        })
    }

    #[test]
    fn model_picker_matches_pi_layout() {
        use crate::config::Reasoning;
        use crate::tui::app::{ModelChoice, ModelsState};
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new(
            "deepseek-flash".into(),
            "/tmp/project".into(),
            Reasoning::Auto,
        );
        app.models = Some(ModelsState::ready(
            vec![
                ModelChoice::new("deepseek", "deepseek-flash"),
                ModelChoice::new("deepseek", "deepseek-v4-pro"),
                ModelChoice::new("portkey", "deepseek-flash"),
            ],
            "deepseek".to_string(),
            "deepseek-flash".to_string(),
            Some("deepseek-v4-pro".to_string()),
        ));
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer().clone();
        let text: String = (0..buffer.area.height)
            .map(|y| {
                let row: String = (0..buffer.area.width)
                    .map(|x| buffer[(x, y)].symbol())
                    .collect();
                format!("{row}\n")
            })
            .collect();

        assert!(text.contains("Models from every logged-in provider. Use /connect to add more."));
        assert!(text.contains("deepseek-flash [deepseek]"));
        assert!(text.contains("deepseek-flash [portkey]"));
        assert!(text.contains("deepseek-v4-pro [deepseek] · default"));
        assert!(text.contains("Model Name: DeepSeek V4.1 Flash"));
        assert!(text.contains("Model catalogs refreshed."));
        assert!(
            text.contains("Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel")
        );
    }

    #[test]
    fn footer_token_format_matches_pi() {
        assert_eq!(format_tokens(999), "999");
        assert_eq!(format_tokens(1_200), "1.2k");
        assert_eq!(format_tokens(12_000), "12k");
        assert_eq!(format_tokens(107_800), "108k");
        assert_eq!(format_tokens(1_200_000), "1.2M");
        assert_eq!(format_tokens(12_000_000), "12M");
    }

    #[test]
    fn footer_truncates_with_three_dots() {
        assert_eq!(truncate_dots("abcdefgh", 5), "ab...");
        assert_eq!(truncate_dots("abc", 5), "abc");
    }

    #[test]
    fn footer_shows_cache_cost_and_extension_statuses() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.tokens_in = 1_000;
        app.tokens_out = 500;
        app.tokens_cache_read = 800;
        app.tokens_cache_write = 200;
        app.cache_hit_rate = Some(80.0);
        app.cost = 0.1234;
        app.context_used = 20;
        app.context_limit = 100;
        app.extension_statuses.insert("a".into(), "first".into());
        app.extension_statuses.insert("b".into(), "second".into());
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let row = row_of(buffer, "CH80.0%").expect("cache hit rate");
        let footer: String = (0..buffer.area.width)
            .map(|x| buffer[(x, row)].symbol())
            .collect();
        assert!(footer.contains("R800"));
        assert!(footer.contains("W200"));
        assert!(footer.contains("$0.123"));
        assert!(row_of(buffer, "first second").is_some());
    }

    /// A subscription provider's cost is an estimate of what the plan would be
    /// billed, so Pi marks it `(sub)`; the marker is shown even before a turn
    /// reports usage, which is the one thing that makes the number honest.
    #[test]
    fn footer_marks_a_subscription_cost() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.subscription = true;
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let row = row_of(buffer, "$0.000").expect("subscription cost");
        let footer: String = (0..buffer.area.width)
            .map(|x| buffer[(x, row)].symbol())
            .collect();
        assert!(footer.contains("$0.000 (sub)"), "{footer}");
    }

    /// Experimental features wear Pi's `xp` marker after the context gauge.
    #[test]
    fn footer_marks_experimental_features() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.experimental = true;
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        assert!(row_of(buffer, "xp").is_some());
    }

    /// A wide glyph occupies two columns, so a footer that measured code points
    /// would let a CJK model or session name overflow the row.
    #[test]
    fn footer_measures_wide_characters_in_columns() {
        let wide = "한글".repeat(30);
        assert_eq!(text_width(&wide), 120);
        let out = truncate_dots(&wide, 93);
        assert!(text_width(&out) <= 93, "{}", text_width(&out));
        assert!(out.ends_with("..."));
        // A wide character is never split in half.
        assert!(out.chars().all(|ch| ch == '한' || ch == '글' || ch == '.'));

        let line = aligned_row(
            vec![Span::raw("↑1.2k")],
            vec![Span::raw("模".repeat(30))],
            60,
        );
        assert!(line.width() <= 60, "{}", line.width());
    }

    /// The provider is named to tell several apart, but Pi drops it when the
    /// row cannot hold both it and the model rather than squeezing the model.
    #[test]
    fn footer_drops_the_provider_when_the_row_cannot_hold_it() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new(
            "a-model-name".into(),
            "/tmp/project".into(),
            Reasoning::Auto,
        );
        app.provider = "a-rather-long-provider-name".into();
        app.available_providers = 2;
        app.tokens_in = 123_456;
        let mut terminal = Terminal::new(TestBackend::new(24, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let row = row_of(buffer, "↑123k").expect("stats");
        let footer: String = (0..buffer.area.width)
            .map(|x| buffer[(x, row)].symbol())
            .collect();
        assert!(!footer.contains("provider"), "{footer}");
    }

    #[test]
    fn assistant_reply_reflows_around_its_speaker_prefix() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        // The transcript is inset by a column on each side and the reply's first
        // line carries the `◆` mark, so a 133-column terminal wraps the body at
        // the 131 the pane showed.
        let body = "**Short answer: no code change is needed in either, but both do get the new behavior \u{2014} and I found one real asymmetry while checking, which I fixed.**";
        let mut app = App::new("model".into(), "/tmp/project".into(), Reasoning::Auto);
        app.items.push(ChatItem::Assistant {
            text: body.into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        let mut terminal = Terminal::new(TestBackend::new(133, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer().clone();

        let row_of_text = |needle: &str| {
            let row = row_of(&buffer, needle)?;
            let line: String = (0..buffer.area.width)
                .map(|x| buffer[(x, row)].symbol())
                .collect();
            Some(line)
        };

        let head = row_of_text("\u{25c6} Short answer").expect("speaker mark");
        assert!(
            head.contains("asymmetry while"),
            "the mark line carries the first words: {head}"
        );
        let tail = row_of_text("checking,").expect("tail of the reply");
        assert!(
            tail.contains("checking, which I fixed."),
            "the tail continues on the same line instead of orphaning: {tail}"
        );
    }

    #[test]
    fn footer_stacks_project_above_stats_and_right_aligned_model() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.status = "ready".into();
        app.git_branch = Some("main".into());
        let mut terminal = Terminal::new(TestBackend::new(69, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer().clone();

        let project_row = row_of(&buffer, "/tmp/project").expect("project row");
        let controls_row = project_row + 1;
        assert_eq!(row_of(&buffer, "(main)"), Some(project_row));
        assert_eq!(row_of(&buffer, "gpt-4o"), Some(controls_row));
        assert_eq!(row_of(&buffer, "auto"), Some(controls_row));
        // The composer's bottom rule sits directly above the footer.
        let border: String = (0..buffer.area.width)
            .map(|x| buffer[(x, project_row - 1)].symbol())
            .collect();
        assert_eq!(border, "─".repeat(buffer.area.width as usize));

        let text: String = (0..buffer.area.width)
            .map(|x| buffer[(x, controls_row)].symbol())
            .collect();
        assert!(text.trim_end().ends_with("gpt-4o • auto"));
        assert!(!text.contains("Enter send"));
        assert!(!text.contains("Ctrl+O"));
    }

    #[test]
    fn composer_rule_shows_working_status_without_duplicating_footer_usage() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.status = "ready".into();
        app.busy = true;
        app.busy_since = Some(std::time::Instant::now());
        app.tokens_in = 107_800;
        app.tokens_out = 4_800;
        app.context_used = 20;
        app.context_limit = 100;
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();

        let input_row = row_of(buffer, "ready").expect("working status on the top rule");
        let row: String = (0..buffer.area.width)
            .map(|x| buffer[(x, input_row)].symbol())
            .collect();
        assert!(row.contains("ready"));
        assert!(!row.contains("Esc clear"));
        assert!(!row.contains("/exit quit"));
        assert!(!row.contains("108k"));
        assert!(!row.contains("20%"));

        let footer_row = row_of(buffer, "108k").expect("usage moves to the footer");
        let footer: String = (0..buffer.area.width)
            .map(|x| buffer[(x, footer_row)].symbol())
            .collect();
        assert!(footer.contains("↑108k"));
        assert!(footer.contains("↓4.8k"));
        // The context gauge carries Pi's one decimal.
        assert!(footer.contains("20.0%/100"));
        assert!(footer.contains("(auto)"));
    }

    #[test]
    fn composer_rule_asks_the_pending_approval() {
        use crate::config::Reasoning;
        use crate::tui::app::PendingApproval;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.busy = true;
        app.busy_since = Some(std::time::Instant::now());
        app.status = "waiting for approval".into();
        app.pending_approval = Some(PendingApproval {
            id: 7,
            tool: "bash".into(),
        });
        let mut terminal = Terminal::new(TestBackend::new(120, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();

        let row = row_of(buffer, "approve").expect("the question takes the composer rule");
        let line: String = (0..buffer.area.width)
            .map(|x| buffer[(x, row)].symbol())
            .collect();
        assert!(line.contains("approve `bash`?"));
        assert!(line.contains("a = always"));
        assert!(line.contains("Esc deny"));
        assert!(
            !line.contains("Esc clear"),
            "Esc answers while a tool waits"
        );
    }

    #[test]
    fn the_composer_paints_its_attachments_above_the_message() {
        use crate::config::Reasoning;
        use ratatui::backend::{Backend, TestBackend};
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.input = "look at this".into();
        app.input_cursor = app.input.len();
        app.add_attachment_from(
            crate::llm::ContentPart::ImageUrl {
                image_url: crate::llm::ImageUrl {
                    url: "data:image/png;base64,AAAA".into(),
                    detail: None,
                },
            },
            std::path::PathBuf::from("/tmp/shot.png"),
        );

        let mut terminal = Terminal::new(TestBackend::new(60, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let attachment = row_of(buffer, "/tmp/shot.png").expect("the attachment is named");
        let message = row_of(buffer, "look at this").expect("the message is painted");
        assert_eq!(message, attachment + 2, "a blank row keeps them apart");
        // The caret is in the message, below what is attached to it.
        let caret = terminal.backend_mut().get_cursor_position().unwrap();
        assert_eq!(caret.y, message);

        // A terminal too short for the rows the composer asks for must not
        // panic, and the message box still takes its own frame.
        let mut small = Terminal::new(TestBackend::new(20, 6)).unwrap();
        small.draw(|frame| draw(frame, &mut app)).unwrap();
    }

    #[test]
    fn composer_keeps_its_caret_while_the_agent_is_busy() {
        use crate::config::Reasoning;
        use ratatui::backend::{Backend, TestBackend};
        use ratatui::layout::Position;
        use ratatui::Terminal;

        // A multiline message long enough to scroll the composer, so the caret
        // checks follow the wrapped, scrolled position and not just column 0.
        let input = "first line\nsecond line\nthird line\nfourth line\nqueued steering";
        let caret = |busy: bool| {
            let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
            app.input = input.into();
            app.input_cursor = app.input.len();
            app.busy = busy;
            app.busy_since = busy.then(std::time::Instant::now);
            // Each render gets a fresh backend, whose cursor starts at the
            // origin; a busy frame that places no caret would leave it there.
            let mut terminal = Terminal::new(TestBackend::new(60, 24)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            terminal.backend_mut().get_cursor_position().unwrap()
        };

        let idle = caret(false);
        let busy = caret(true);
        assert_ne!(busy, Position::ORIGIN);
        assert_eq!(busy, idle);
    }

    #[test]
    fn suggestion_hit_testing_tracks_the_visible_window() {
        use crate::config::Reasoning;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.set_input("/".to_string());
        app.suggestions = (0..10)
            .map(|index| crate::tui::app::CommandHint {
                insert: None,
                name: format!("command-{index}"),
                description: String::new(),
            })
            .collect();
        app.suggestion_index = 9;
        let area = Rect::new(0, 0, 80, 24);

        assert_eq!(suggestion_index_at(&app, area, 3, 9), Some(2));
        assert_eq!(suggestion_index_at(&app, area, 3, 16), Some(9));
        assert_eq!(suggestion_index_at(&app, area, 0, 9), None);
    }

    #[test]
    fn suggestion_keeps_a_long_command_name_and_ellipsizes_its_description() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.set_input("/add".to_string());
        app.suggestions = vec![crate::tui::app::CommandHint {
            insert: None,
            name: "add-editorial-cross-links-page-type".to_string(),
            description: "Add a new page type to the editorial cross-links feature. Use when the \
                          user wants to add a new page type for a specific vertical."
                .to_string(),
        }];
        let mut terminal = Terminal::new(TestBackend::new(120, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let title_row = row_of(buffer, "click or Tab to complete").expect("suggestion title");
        let item_row: String = (0..buffer.area.width)
            .map(|x| buffer[(x, title_row + 1)].symbol())
            .collect();
        // The command name is shown in full; only the description is clipped,
        // and it ends with an ellipsis rather than mid-word.
        assert!(
            item_row.contains("/add-editorial-cross-links-page-type"),
            "{item_row}"
        );
        assert!(item_row.contains("Add a new page type"), "{item_row}");
        assert!(item_row.contains('…'), "{item_row}");
    }

    #[test]
    fn usage_bar_takes_the_bottom_row_when_enabled() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.cost = 0.0;
        let settings = crate::portkey_usage::UsageSettings {
            enabled: true,
            user: "firstname.lastname".into(),
            budget: Some(600.0),
            ..Default::default()
        };
        let mut bar = crate::portkey_usage::UsageBar::new(&settings);
        bar.apply(Ok(crate::portkey_usage::Snapshot {
            today: 20.61,
            month: 220.69,
        }));
        app.usage = Some(bar);

        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();

        let row = row_of(buffer, "Today: $20.61").expect("usage bar row");
        assert_eq!(row, buffer.area.height - 1);
        let text: String = (0..buffer.area.width)
            .map(|x| buffer[(x, row)].symbol())
            .collect();
        assert!(text.starts_with("→ firstname.lastname"));
        assert!(text.contains("Session: $0.00"));
        assert!(text.contains("Month: $220.69 / $600.00"));

        let theme = crate::theme::Theme::dark();
        for x in 0..buffer.area.width {
            assert_eq!(buffer[(x, row)].bg, theme.usage_bar_bg);
        }
    }

    #[test]
    fn usage_bar_is_absent_by_default() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        assert!(app.usage.is_none());
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        assert_eq!(row_of(terminal.backend().buffer(), "Session:"), None);
    }

    #[test]
    fn footer_omits_branch_outside_a_git_repo() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new(
            "gpt-4o".into(),
            "/path/that/is/not/a/repository".into(),
            Reasoning::Auto,
        );
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        assert_eq!(row_of(buffer, "(main)"), None);
    }

    #[test]
    fn marketplaces_overlay_renders_marketplace_and_plugins() {
        use crate::config::Reasoning;
        use crate::plugin_registry::{MarketplaceOverview, MarketplacePluginOverview};
        use crate::tui::app::MarketplacesState;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let mut app = App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);
        app.marketplaces = Some(MarketplacesState::ready(vec![MarketplaceOverview {
            name: "team-plugins".into(),
            source: "https://github.com/acme/team-plugins".into(),
            path: "/tmp/marketplaces/team-plugins".into(),
            owner: Some("acme".into()),
            plugins: vec![
                MarketplacePluginOverview {
                    name: "onboarding-guide".into(),
                    description: Some("a guide".into()),
                    version: Some("1.0.0".into()),
                    installed: true,
                    enabled: true,
                },
                MarketplacePluginOverview {
                    name: "android-core".into(),
                    description: None,
                    version: None,
                    installed: false,
                    enabled: false,
                },
            ],
            error: None,
        }]));

        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        assert!(row_of(buffer, "marketplaces").is_some(), "title");
        assert!(row_of(buffer, "team-plugins").is_some(), "marketplace row");
        assert!(row_of(buffer, "Plugins").is_some(), "plugins header");
        assert!(
            row_of(buffer, "onboarding-guide").is_some(),
            "installed plugin"
        );
        assert!(row_of(buffer, "android-core").is_some(), "available plugin");
        assert!(row_of(buffer, "Ctrl+A add").is_some(), "footer hint");

        // A cramped terminal must not panic in any of the sub-layouts.
        let mut small = Terminal::new(TestBackend::new(40, 12)).unwrap();
        small.draw(|frame| draw(frame, &mut app)).unwrap();
    }

    #[test]
    fn translated_form_labels_align_values_and_carets_in_terminal_cells() {
        use crate::tui::app::{ConnectField, UsageState};
        use ratatui::backend::{Backend, TestBackend};
        use ratatui::Terminal;

        for lang in crate::i18n::Language::ALL {
            for value in ["z".to_string(), "界x".to_string(), "界".repeat(100)] {
                for connect in [true, false] {
                    let mut app = App::new("model".into(), "/tmp/project".into(), Reasoning::Auto);
                    app.lang = *lang;
                    if connect {
                        app.connect = Some(ConnectState {
                            step: ConnectStep::Options {
                                provider: "portkey".into(),
                            },
                            focus: ConnectField::Model,
                            input: value.clone(),
                            model: "z".into(),
                            base_url: "z".into(),
                            portkey_config: "z".into(),
                            ..ConnectState::new()
                        });
                    } else {
                        let mut state =
                            UsageState::new(crate::portkey_usage::UsageSettings::default());
                        state.selected = UsageField::ALL
                            .iter()
                            .position(|field| *field == UsageField::User)
                            .unwrap();
                        state.editing = true;
                        state.input = value.clone();
                        state.settings.metadata_key = "z".into();
                        app.usage_modal = Some(state);
                    }
                    let mut terminal = Terminal::new(TestBackend::new(100, 40)).unwrap();
                    terminal.draw(|frame| draw(frame, &mut app)).unwrap();
                    let cursor = terminal.backend_mut().get_cursor_position().unwrap();
                    let buffer = terminal.backend().buffer();
                    let first = value.chars().next().unwrap().to_string();
                    let value_start = (0..cursor.x)
                        .find(|x| buffer[(*x, cursor.y)].symbol() == first)
                        .unwrap_or_else(|| {
                            panic!("missing value: {lang:?}, connect={connect}, cursor={cursor:?}")
                        });
                    assert_eq!(
                        buffer[(value_start, cursor.y + 1)].symbol(),
                        "z",
                        "aligned values: {lang:?}, connect={connect}"
                    );
                    let last = if value.chars().count() > 10 {
                        "…"
                    } else if value == "z" {
                        "z"
                    } else {
                        "x"
                    };
                    assert_eq!(
                        buffer[(cursor.x - 1, cursor.y)].symbol(),
                        last,
                        "caret follows the displayed value: {lang:?}, connect={connect}"
                    );
                }
            }
        }
    }

    #[test]
    fn dialog_inputs_place_a_cursor_at_the_end_of_the_value() {
        use crate::config::Reasoning;
        use crate::tui::app::{ConnectState, UsageState};
        use ratatui::backend::{Backend, TestBackend};
        use ratatui::Terminal;

        let new_app = || App::new("gpt-4o".into(), "/tmp/project".into(), Reasoning::Auto);

        let connect_caret = |input: &str| {
            let mut app = new_app();
            app.connect = Some(ConnectState {
                step: ConnectStep::Key {
                    provider: "openai".into(),
                },
                input: input.into(),
                connected: Vec::new(),
                ..ConnectState::new()
            });
            let mut terminal = Terminal::new(TestBackend::new(80, 28)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            terminal.backend_mut().get_cursor_position().unwrap()
        };
        let bare = connect_caret("");
        let typed = connect_caret("abcd");
        assert!(typed.y > 0, "the key input has a cursor");
        assert_eq!(typed.x - bare.x, 4, "cursor follows the masked key");
        assert_eq!(typed.y, bare.y);

        let usage_caret = |input: &str| {
            let mut app = new_app();
            let mut state = UsageState::new(crate::portkey_usage::UsageSettings::default());
            state.selected = UsageField::ALL
                .iter()
                .position(|field| *field == UsageField::ApiKey)
                .unwrap();
            state.editing = true;
            state.input = input.into();
            app.usage_modal = Some(state);
            let mut terminal = Terminal::new(TestBackend::new(80, 28)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            terminal.backend_mut().get_cursor_position().unwrap()
        };
        let bare = usage_caret("");
        let typed = usage_caret("abcd");
        assert!(typed.y > 0, "the usage input has a cursor");
        assert_eq!(typed.x - bare.x, 4, "cursor follows the masked API key");
        assert_eq!(typed.y, bare.y);

        let options_caret = |input: &str| {
            let mut app = new_app();
            app.connect = Some(ConnectState {
                step: ConnectStep::Options {
                    provider: "portkey".into(),
                },
                input: input.into(),
                focus: crate::tui::app::ConnectField::Model,
                ..ConnectState::new()
            });
            let mut terminal = Terminal::new(TestBackend::new(80, 28)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            terminal.backend_mut().get_cursor_position().unwrap()
        };
        let bare = options_caret("");
        let typed = options_caret("abcd");
        assert!(typed.y > 0, "the options row has a cursor");
        assert_eq!(typed.x - bare.x, 4, "cursor follows the option value");
        assert_eq!(typed.y, bare.y);
    }
}

#[cfg(test)]
mod wrap_parity_tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    #[test]
    fn tabular_tool_output_never_sends_tabs_to_the_terminal() {
        let output = "vscode (macos-latest)\tpending\t0\thttps://github.com/example/actions/runs/39037330499/job/1174096966\nvscode (ubuntu-latest)\tpending\t0\thttps://github.com/example/actions/runs/39037330499/job/1174096967";
        for width in [40, 80, 120] {
            for item in [
                ChatItem::ToolProgress {
                    name: "bash".into(),
                    output: output.into(),
                },
                ChatItem::ToolResult {
                    name: "bash".into(),
                    args: r#"{"command":"gh pr checks 208"}"#.into(),
                    output: format!("{output}\n[exit: 8]"),
                    is_error: true,
                    diff: None,
                    millis: 0,
                },
            ] {
                let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
                app.items.push(item);
                let mut terminal = Terminal::new(TestBackend::new(width, 28)).unwrap();
                terminal.draw(|frame| draw(frame, &mut app)).unwrap();
                assert!(app.lines.iter().all(|line| line.width() < width as usize));
                for cell in &terminal.backend().buffer().content {
                    assert!(
                        !cell.symbol().chars().any(char::is_control),
                        "control character in terminal cell: {:?}",
                        cell.symbol()
                    );
                }
                assert!(app.transcript_text().contains("pending"));
            }
        }
    }

    /// The rows a wrap produced, which is what the parity check compares.
    fn segments(text: &str, width: usize) -> Vec<String> {
        wrap(text, width, 0)
            .into_iter()
            .map(|(segment, _)| segment)
            .collect()
    }

    fn ratatui_lines(text: &str, width: u16, height: u16) -> Vec<String> {
        let backend = TestBackend::new(width, height);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| {
                let paragraph = Paragraph::new(text).wrap(Wrap { trim: false });
                frame.render_widget(paragraph, frame.area());
            })
            .unwrap();
        let buffer = terminal.backend().buffer().clone();
        let mut out = Vec::new();
        for y in 0..height {
            let mut line = String::new();
            let mut x = 0;
            while x < width {
                let symbol = buffer[(x, y)].symbol();
                line.push_str(symbol);
                x += text_width(symbol).max(1) as u16;
            }
            out.push(line.trim_end().to_string());
        }
        out
    }

    #[test]
    fn carriage_returns_never_reach_the_buffer() {
        use crate::config::Reasoning;
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;

        let output = "Cloning into 'x'...\nUpdating files:  74% (1879/2512)\rUpdating files:  75% (1884/2512)\rUpdating files: 100% (2512/2512), done.\n[exit: 0]";
        let mut app = App::new("m".into(), "/tmp".into(), Reasoning::Auto);
        app.items.push(ChatItem::ToolResult {
            name: "bash".into(),
            args: "{\"command\":\"git clone x\"}".into(),
            output: output.into(),
            is_error: false,
            diff: None,
            millis: 0,
        });
        let mut terminal = Terminal::new(TestBackend::new(80, 28)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let mut screen = String::new();
        for y in 0..28 {
            for x in 0..80 {
                screen.push_str(buffer[(x, y)].symbol());
            }
            screen.push('\n');
        }
        assert!(!screen.contains('\r'), "carriage return leaked: {screen:?}");
        assert!(screen.contains("Updating files: 100% (2512/2512), done."));
        assert!(!screen.contains("74%"));
    }

    #[test]
    fn wide_character_wrap_preserves_text_without_overflow() {
        for text in ["项目中的终端输出需要正确换行", "e\u{301}e\u{301}项目测试"] {
            for width in 2..30 {
                let rows = segments(text, width);
                assert!(
                    rows.iter().all(|row| text_width(row) <= width),
                    "{text:?} at {width}"
                );
                assert_eq!(rows.concat(), text);
            }
        }
    }

    #[test]
    fn wrap_matches_ratatui_line_breaks() {
        let texts = [
            "the quick brown fox",
            "aaaaaaaaaaaaaaaaaaaaaaaaa",
            "foo  bar  baz",
            "hello world ",
            "12 34 56 78 9 10 11 12 13",
            "a bb ccc dddd eeeee ffffff ggggggg",
            "word ",
            "e\u{301}e\u{301}e\u{301} hello world",
            " supercalifragilisticexpialidocious tail",
        ];
        for text in texts {
            for width in 4u16..30 {
                let ours: Vec<String> = segments(text, width as usize)
                    .into_iter()
                    .map(|line| line.trim_end().to_string())
                    .filter(|line| !line.is_empty())
                    .collect();
                let theirs: Vec<String> = ratatui_lines(text, width, 20)
                    .into_iter()
                    .filter(|line| !line.is_empty())
                    .collect();
                assert_eq!(ours, theirs, "text={text:?} width={width}");
            }
        }
    }
}
