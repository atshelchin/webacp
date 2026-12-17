//! `webacp doc <file>`: extract clean Markdown or JSON from PDF, Word, Excel, or PowerPoint files.

use std::path::PathBuf;

use crate::docs::{ExtractOptions, extract_file};

pub fn doc(
    file: PathBuf,
    pages: Option<String>,
    sheet: Option<String>,
    rows: Option<String>,
    max_chars: usize,
    as_json: bool,
) -> anyhow::Result<()> {
    let opts = ExtractOptions {
        pages,
        sheet,
        rows,
        max_chars: Some(max_chars),
    };
    let extracted = extract_file(&file, &opts)?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&extracted)?);
        return Ok(());
    }
    if !extracted.markdown.is_empty() {
        println!("{}", extracted.markdown);
    }
    if let Some(hint) = extracted.hint {
        eprintln!("\n[{hint}]");
    }
    Ok(())
}
