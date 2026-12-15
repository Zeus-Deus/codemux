use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Identity {
    Local,

    #[allow(dead_code)]
    Cloud {
        user_id: String,
        org_id: String,
        role: String,
    },
}

impl Identity {
    pub fn local() -> Self {
        Self::Local
    }
}
