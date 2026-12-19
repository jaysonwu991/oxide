use super::{frontmatter, Ecosystem, Skill};

macro_rules! skills {
    ($($name:literal),+ $(,)?) => {
        &[$(($name, include_str!(concat!("skills/", $name, "/SKILL.md")))),+]
    };
}

const SKILLS: &[(&str, &str)] = skills![
    "charts",
    "data-analysis",
    "diagrams",
    "documents",
    "interactive-preview",
    "meeting-notes",
    "pdf",
    "presentations",
    "research",
    "spreadsheets",
    "status-report",
    "writing",
];

pub(super) fn load(ecosystem: &mut Ecosystem) {
    for &(name, raw) in SKILLS {
        let front = frontmatter::parse(raw);
        ecosystem.skills.push(Skill {
            name: name.to_owned(),
            description: front.get_str("description"),
            content: front.body,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn bundled_skills_have_unique_names_and_resolve_with_arguments() {
        let mut ecosystem = Ecosystem::default();
        load(&mut ecosystem);
        let mut names = HashSet::new();
        for &(name, raw) in SKILLS {
            let front = frontmatter::parse(raw);
            assert!(names.insert(name));
            assert_eq!(front.get_str("name").as_deref(), Some(name));
            assert!(!front.get_str("description").unwrap().trim().is_empty());
            assert!(!front.body.trim().is_empty());
            for prefix in ["/", "/skill:"] {
                let command = format!("{prefix}{name} sample input");
                let prompt = ecosystem.resolve_command(&command).unwrap().prompt;
                assert!(prompt.contains(front.body.as_str()));
                assert!(prompt.ends_with("User: sample input"));
            }
        }
    }
}
