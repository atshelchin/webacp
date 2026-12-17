//! Built-in pure-Rust document extraction (`PDF`, `Word`, `Excel/ODS`, `PowerPoint`).
//!
//! Zero external Python / Poppler / LibreOffice / JVM dependencies: everything runs
//! inside the `webacp` binary and returns structured metadata + bounded Markdown so
//! agents and the web UI can paginate large documents without blowing token limits.

use std::collections::BTreeSet;
use std::io::Cursor;
use std::path::Path;

use anyhow::{Context as _, anyhow, bail};
use calamine::{Data, Reader as _};
use serde::{Deserialize, Serialize};

/// Maximum document file size accepted for extraction (32 MiB).
pub const MAX_DOC_BYTES: u64 = 32_000_000;
/// Default character budget returned per extraction call.
pub const DEFAULT_MAX_CHARS: usize = 48_000;
/// Hard ceiling for `max_chars`.
pub const MAX_CHARS_LIMIT: usize = 200_000;
/// Maximum columns included in JSON spreadsheet previews and Markdown tables.
const MAX_SHEET_COLS: usize = 40;
/// Maximum rows returned per sheet preview in a single call.
const MAX_SHEET_ROWS: usize = 300;
/// Default rows shown per sheet when no `rows` range is specified.
const DEFAULT_SHEET_ROWS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocFormat {
    Pdf,
    Docx,
    Doc,
    Xlsx,
    Xls,
    Xlsb,
    Ods,
    Pptx,
    Ppt,
}

impl DocFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            DocFormat::Pdf => "pdf",
            DocFormat::Docx => "docx",
            DocFormat::Doc => "doc",
            DocFormat::Xlsx => "xlsx",
            DocFormat::Xls => "xls",
            DocFormat::Xlsb => "xlsb",
            DocFormat::Ods => "ods",
            DocFormat::Pptx => "pptx",
            DocFormat::Ppt => "ppt",
        }
    }

    pub fn from_ext(ext: &str) -> Option<Self> {
        match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
            "pdf" => Some(DocFormat::Pdf),
            "docx" | "docm" => Some(DocFormat::Docx),
            "doc" => Some(DocFormat::Doc),
            "xlsx" | "xlsm" | "xlam" => Some(DocFormat::Xlsx),
            "xls" | "xla" => Some(DocFormat::Xls),
            "xlsb" => Some(DocFormat::Xlsb),
            "ods" => Some(DocFormat::Ods),
            "pptx" | "pptm" => Some(DocFormat::Pptx),
            "ppt" => Some(DocFormat::Ppt),
            _ => None,
        }
    }
}

pub fn is_supported_name(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .and_then(DocFormat::from_ext)
        .is_some()
}

pub fn is_supported_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .and_then(DocFormat::from_ext)
        .is_some()
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtractOptions {
    /// 1-based page or slide range spec, e.g. `"1-5"` or `"1,3,5-8"`.
    pub pages: Option<String>,
    /// Spreadsheet sheet name or 1-based index.
    pub sheet: Option<String>,
    /// 1-based row range for spreadsheets, e.g. `"1-100"`.
    pub rows: Option<String>,
    /// Maximum characters returned in `markdown` (clamped to `1_000..=200_000`).
    pub max_chars: Option<usize>,
}

impl ExtractOptions {
    fn char_budget(&self) -> usize {
        self.max_chars
            .unwrap_or(DEFAULT_MAX_CHARS)
            .clamp(1_000, MAX_CHARS_LIMIT)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SheetPreview {
    pub name: String,
    pub total_rows: usize,
    pub total_cols: usize,
    pub row_start: usize,
    pub row_end: usize,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub truncated_rows: bool,
    pub truncated_cols: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SlidePreview {
    pub number: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedDoc {
    pub format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shown_pages: Option<Vec<usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheets: Option<Vec<SheetPreview>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slides: Option<Vec<SlidePreview>>,
    pub markdown: String,
    pub truncated: bool,
    pub empty_text_layer: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

/// Extract structured text/Markdown from a document file on disk.
pub fn extract_file(path: &Path, opts: &ExtractOptions) -> anyhow::Result<ExtractedDoc> {
    use std::io::Read as _;
    let meta =
        std::fs::metadata(path).with_context(|| format!("cannot access {}", path.display()))?;
    if !meta.is_file() {
        bail!("{} is not a regular file", path.display());
    }
    if meta.len() > MAX_DOC_BYTES {
        bail!(
            "{} is too large ({} MB; limit {} MB)",
            path.display(),
            meta.len() / 1_000_000,
            MAX_DOC_BYTES / 1_000_000
        );
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(path)
        .with_context(|| format!("cannot open {}", path.display()))?
        .take(MAX_DOC_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_DOC_BYTES {
        bail!(
            "document exceeded maximum size ({} MB)",
            MAX_DOC_BYTES / 1_000_000
        );
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("document");
    extract_bytes(&bytes, name, opts)
}

/// Extract structured text/Markdown from in-memory bytes.
pub fn extract_bytes(
    bytes: &[u8],
    name_hint: &str,
    opts: &ExtractOptions,
) -> anyhow::Result<ExtractedDoc> {
    if bytes.len() as u64 > MAX_DOC_BYTES {
        bail!(
            "document exceeded maximum size ({} MB)",
            MAX_DOC_BYTES / 1_000_000
        );
    }
    let format = detect_format(bytes, name_hint).ok_or_else(|| {
        anyhow!(
            "unsupported document format for {name_hint:?} (supported: PDF, Word, Excel/ODS, PowerPoint)"
        )
    })?;
    let mut doc = match format {
        DocFormat::Pdf => extract_pdf(bytes, name_hint, opts)?,
        DocFormat::Xlsx | DocFormat::Xls | DocFormat::Xlsb | DocFormat::Ods => {
            extract_spreadsheet(bytes, format, opts)?
        }
        DocFormat::Docx | DocFormat::Doc | DocFormat::Pptx | DocFormat::Ppt => {
            extract_office_doc(bytes, format, opts)?
        }
    };
    apply_char_budget(&mut doc, opts.char_budget());
    Ok(doc)
}

fn detect_format(bytes: &[u8], name_hint: &str) -> Option<DocFormat> {
    if let Some(ext) = Path::new(name_hint).extension().and_then(|e| e.to_str())
        && let Some(fmt) = DocFormat::from_ext(ext)
    {
        return Some(fmt);
    }
    if bytes.starts_with(b"%PDF-") || unpdf::detect_format_from_bytes(bytes).is_ok() {
        return Some(DocFormat::Pdf);
    }
    if let Ok(fmt) = undoc::detect_format_from_bytes(bytes) {
        return Some(match fmt {
            undoc::FormatType::Docx => DocFormat::Docx,
            undoc::FormatType::Doc => DocFormat::Doc,
            undoc::FormatType::Xlsx => DocFormat::Xlsx,
            undoc::FormatType::Xls => DocFormat::Xls,
            undoc::FormatType::Pptx => DocFormat::Pptx,
            undoc::FormatType::Ppt => DocFormat::Ppt,
        });
    }
    None
}

/// Parse `"1-5"` or `"1,3,5-8"` into sorted unique 1-based indices within `1..=max`.
fn parse_range_spec(spec: &str, max: usize, kind: &str) -> anyhow::Result<Vec<usize>> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        bail!("`{kind}` specification is empty");
    }
    if max == 0 {
        return Ok(Vec::new());
    }
    let mut selected = BTreeSet::new();
    for part in trimmed.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some((a, b)) = part.split_once('-') {
            let start: usize = a
                .trim()
                .parse()
                .map_err(|_| anyhow!("invalid {kind} number in {part:?}"))?;
            let end: usize = b
                .trim()
                .parse()
                .map_err(|_| anyhow!("invalid {kind} number in {part:?}"))?;
            if start == 0 || end == 0 || start > end {
                bail!("invalid {kind} range {part:?} (must be 1-based start <= end)");
            }
            if start > max {
                continue;
            }
            for n in start..=end.min(max) {
                selected.insert(n);
            }
        } else {
            let n: usize = part
                .parse()
                .map_err(|_| anyhow!("invalid {kind} number {part:?}"))?;
            if n == 0 {
                bail!("{kind} numbers are 1-based (got 0)");
            }
            if n <= max {
                selected.insert(n);
            }
        }
    }
    if selected.is_empty() {
        bail!("requested {kind} {trimmed:?} out of range (total {max})");
    }
    Ok(selected.into_iter().collect())
}

fn parse_row_window(spec: Option<&str>, total_rows: usize) -> anyhow::Result<(usize, usize)> {
    if total_rows == 0 {
        return Ok((1, 0));
    }
    let Some(spec) = spec.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((1, total_rows.min(DEFAULT_SHEET_ROWS)));
    };
    if let Some((a, b)) = spec.split_once('-') {
        let start: usize = a
            .trim()
            .parse()
            .map_err(|_| anyhow!("invalid row start in {spec:?}"))?;
        let end: usize = b
            .trim()
            .parse()
            .map_err(|_| anyhow!("invalid row end in {spec:?}"))?;
        if start == 0 || end < start {
            bail!("invalid row range {spec:?} (use e.g. \"1-100\")");
        }
        let capped_end = end
            .min(start.saturating_add(MAX_SHEET_ROWS - 1))
            .min(total_rows);
        if start > total_rows {
            return Ok((total_rows, total_rows.saturating_sub(1)));
        }
        Ok((start, capped_end))
    } else {
        let n: usize = spec
            .parse()
            .map_err(|_| anyhow!("invalid row count {spec:?}"))?;
        if n == 0 {
            bail!("row numbers are 1-based");
        }
        Ok((1, n.min(MAX_SHEET_ROWS).min(total_rows)))
    }
}

fn non_ws_chars(s: &str) -> usize {
    s.chars().filter(|c| !c.is_whitespace()).count()
}

fn extract_pdf(
    bytes: &[u8],
    name_hint: &str,
    opts: &ExtractOptions,
) -> anyhow::Result<ExtractedDoc> {
    let parse_opts = unpdf::ParseOptions::new().lenient().with_resources(false);
    let doc = unpdf::parse_bytes_with_options(bytes, parse_opts)
        .map_err(|e| anyhow!("failed to parse PDF {name_hint:?}: {e}"))?;
    let total_pages = doc.page_count() as usize;
    let shown_pages = match opts
        .pages
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(spec) => Some(parse_range_spec(spec, total_pages, "page")?),
        None => None,
    };

    let mut render_opts = unpdf::RenderOptions::new().with_refine();
    render_opts.preserve_line_breaks = false;
    render_opts.page_markers = if total_pages > 1 {
        unpdf::PageMarkerStyle::Comment
    } else {
        unpdf::PageMarkerStyle::None
    };
    if let Some(ref pages) = shown_pages {
        render_opts = render_opts.with_page_list(pages.iter().map(|&n| n as u32).collect());
    }

    let markdown = unpdf::render::to_markdown(&doc, &render_opts)
        .map_err(|e| anyhow!("failed to render PDF {name_hint:?}: {e}"))?
        .trim()
        .to_string();

    let empty_text_layer = total_pages > 0 && non_ws_chars(&markdown) < 12;
    let mut hint = None;
    if empty_text_layer {
        hint = Some(format!(
            "PDF has {total_pages} page(s) with no extractable text layer (likely a scanned image PDF)."
        ));
    } else if let Some(ref pages) = shown_pages
        && pages.len() < total_pages
    {
        let first = pages.first().copied().unwrap_or(1);
        let last = pages.last().copied().unwrap_or(total_pages);
        hint = Some(format!(
            "Showing pages {first}–{last} of {total_pages}. Request other pages via `pages` (e.g. \"{}-\").",
            (last + 1).min(total_pages)
        ));
    }

    Ok(ExtractedDoc {
        format: DocFormat::Pdf.as_str().to_string(),
        title: doc.metadata.title.filter(|t| !t.trim().is_empty()),
        page_count: Some(total_pages),
        shown_pages,
        sheets: None,
        slides: None,
        markdown,
        truncated: false,
        empty_text_layer,
        hint,
    })
}

fn format_cell(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.trim().to_string(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => {
            if !f.is_finite() {
                return String::new();
            }
            if f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{:.0}", f)
            } else {
                f.to_string()
            }
        }
        Data::Bool(b) => b.to_string(),
        Data::DateTime(dt) => {
            if let Some(iso) = dt.as_datetime() {
                if iso.time() == chrono::NaiveTime::MIN {
                    iso.date().format("%Y-%m-%d").to_string()
                } else {
                    iso.format("%Y-%m-%d %H:%M:%S").to_string()
                }
            } else {
                dt.to_string()
            }
        }
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("#{e:?}"),
    }
}

fn md_escape_cell(s: &str) -> String {
    s.replace('|', "\\|")
        .replace(['\r', '\n'], " ")
        .trim()
        .to_string()
}

fn extract_spreadsheet(
    bytes: &[u8],
    format: DocFormat,
    opts: &ExtractOptions,
) -> anyhow::Result<ExtractedDoc> {
    let cursor = Cursor::new(bytes);
    let mut wb = match format {
        DocFormat::Xlsx => calamine::open_workbook_from_rs::<calamine::Xlsx<_>, _>(cursor)
            .map(calamine::Sheets::Xlsx)
            .map_err(calamine::Error::Xlsx),
        DocFormat::Xls => calamine::open_workbook_from_rs::<calamine::Xls<_>, _>(cursor)
            .map(calamine::Sheets::Xls)
            .map_err(calamine::Error::Xls),
        DocFormat::Xlsb => calamine::open_workbook_from_rs::<calamine::Xlsb<_>, _>(cursor)
            .map(calamine::Sheets::Xlsb)
            .map_err(calamine::Error::Xlsb),
        DocFormat::Ods => calamine::open_workbook_from_rs::<calamine::Ods<_>, _>(cursor)
            .map(calamine::Sheets::Ods)
            .map_err(calamine::Error::Ods),
        _ => calamine::open_workbook_auto_from_rs(cursor),
    }
    .or_else(|_| calamine::open_workbook_auto_from_rs(Cursor::new(bytes)))
    .map_err(|e| anyhow!("failed to open spreadsheet: {e}"))?;

    let all_sheets = wb.sheet_names();
    if all_sheets.is_empty() {
        return Ok(ExtractedDoc {
            format: format.as_str().to_string(),
            title: None,
            page_count: Some(0),
            shown_pages: None,
            sheets: Some(Vec::new()),
            slides: None,
            markdown: String::new(),
            truncated: false,
            empty_text_layer: true,
            hint: Some("Workbook has no sheets.".into()),
        });
    }

    let selected_names: Vec<String> = match opts
        .sheet
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(wanted) => {
            if let Some(exact) = all_sheets.iter().find(|s| s.as_str() == wanted) {
                vec![exact.clone()]
            } else if let Some(ci) = all_sheets.iter().find(|s| s.eq_ignore_ascii_case(wanted)) {
                vec![ci.clone()]
            } else if let Ok(idx) = wanted.parse::<usize>()
                && idx >= 1
                && idx <= all_sheets.len()
            {
                vec![all_sheets[idx - 1].clone()]
            } else {
                bail!(
                    "sheet {wanted:?} not found (available: {})",
                    all_sheets.join(", ")
                );
            }
        }
        None => all_sheets.clone(),
    };

    let mut sheets = Vec::with_capacity(selected_names.len());
    let mut md_sections = Vec::with_capacity(selected_names.len());
    let mut any_truncated = false;

    for name in &selected_names {
        let range = wb
            .worksheet_range(name)
            .map_err(|e| anyhow!("failed to read sheet {name:?}: {e}"))?;
        let (total_rows, total_cols) = range.get_size();
        let cols = total_cols.min(MAX_SHEET_COLS);
        let truncated_cols = total_cols > MAX_SHEET_COLS;

        let all_rows: Vec<Vec<String>> = range
            .rows()
            .map(|r| {
                let mut cells: Vec<String> = r.iter().take(cols).map(format_cell).collect();
                while cells.len() < cols {
                    cells.push(String::new());
                }
                cells
            })
            .collect();

        // Treat row 1 as header when no explicit window offset > 1 hides it, or still keep
        // row 1 labels as column headers for tabular ergonomics.
        let header_row = all_rows.first().cloned().unwrap_or_default();
        let headers: Vec<String> = if cols == 0 {
            Vec::new()
        } else if header_row.iter().any(|c| !c.is_empty()) {
            header_row
                .iter()
                .enumerate()
                .map(|(i, c)| {
                    if c.is_empty() {
                        format!("Col {}", i + 1)
                    } else {
                        c.clone()
                    }
                })
                .collect()
        } else {
            (0..cols).map(|i| format!("Col {}", i + 1)).collect()
        };

        let (row_start, row_end) = parse_row_window(opts.rows.as_deref(), total_rows)?;
        let data_rows: Vec<Vec<String>> = if row_start <= row_end && row_start >= 1 {
            // If `row_start == 1` and there is at least 1 row and we already promoted row 1 to
            // `headers`, slice rows[1..row_end] so the header isn't duplicated in JSON preview.
            let slice_start = if row_start == 1 && !all_rows.is_empty() {
                1
            } else {
                row_start - 1
            };
            all_rows[slice_start..row_end.min(all_rows.len())].to_vec()
        } else {
            Vec::new()
        };
        let truncated_rows = total_rows > row_end || truncated_cols;
        if truncated_rows {
            any_truncated = true;
        }

        // Build clean Markdown table for this sheet
        let mut section = format!("## Sheet: {name}");
        if total_rows > 0 && cols > 0 {
            section.push_str(&format!(
                " ({total_rows} rows × {total_cols} cols, showing rows {row_start}–{row_end})"
            ));
        }
        section.push('\n');
        if cols == 0 || total_rows == 0 {
            section.push_str("\n_(empty sheet)_\n");
        } else {
            section.push('\n');
            section.push('|');
            for h in &headers {
                section.push(' ');
                section.push_str(&md_escape_cell(h));
                section.push_str(" |");
            }
            section.push('\n');
            section.push('|');
            for _ in &headers {
                section.push_str(" --- |");
            }
            section.push('\n');
            for row in &data_rows {
                section.push('|');
                for c in row {
                    section.push(' ');
                    section.push_str(&md_escape_cell(c));
                    section.push_str(" |");
                }
                section.push('\n');
            }
        }
        md_sections.push(section);
        sheets.push(SheetPreview {
            name: name.clone(),
            total_rows,
            total_cols,
            row_start,
            row_end,
            headers,
            rows: data_rows,
            truncated_rows,
            truncated_cols,
        });
    }

    let markdown = md_sections.join("\n").trim().to_string();
    let total_sheets = all_sheets.len();
    let hint = if any_truncated {
        Some(format!(
            "Workbook has {total_sheets} sheet(s) [{}]. Pass `sheet` and `rows` (e.g. \"201-400\") to inspect further.",
            all_sheets.join(", ")
        ))
    } else if total_sheets > 1 && selected_names.len() < total_sheets {
        Some(format!(
            "Showing sheet {} of {total_sheets} [{}].",
            selected_names.join(", "),
            all_sheets.join(", ")
        ))
    } else {
        None
    };

    Ok(ExtractedDoc {
        format: format.as_str().to_string(),
        title: None,
        page_count: Some(total_sheets),
        shown_pages: None,
        sheets: Some(sheets),
        slides: None,
        markdown,
        truncated: any_truncated,
        empty_text_layer: false,
        hint,
    })
}

fn slide_title(slide_md: &str, name: Option<&str>) -> Option<String> {
    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(n.to_string());
    }
    for line in slide_md.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("<!--") {
            continue;
        }
        let clean = trimmed.trim_start_matches('#').trim();
        if !clean.is_empty() {
            return Some(clean.chars().take(120).collect());
        }
    }
    None
}

fn extract_office_doc(
    bytes: &[u8],
    format: DocFormat,
    opts: &ExtractOptions,
) -> anyhow::Result<ExtractedDoc> {
    let doc = undoc::parse_bytes(bytes)
        .map_err(|e| anyhow!("failed to parse {} document: {e}", format.as_str()))?;
    let total_sections = doc.sections.len();
    let shown_pages = match opts
        .pages
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(spec) if total_sections > 0 => Some(parse_range_spec(spec, total_sections, "page")?),
        _ => None,
    };

    let mut render_opts = undoc::render::RenderOptions::default()
        .with_images(false)
        .with_refine();
    render_opts.strip_redundant_emphasis_in_headings = true;

    let resource_map: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let doc_fmt = match format {
        DocFormat::Pptx => undoc::FormatType::Pptx,
        DocFormat::Ppt => undoc::FormatType::Ppt,
        DocFormat::Doc => undoc::FormatType::Doc,
        _ => undoc::FormatType::Docx,
    };

    if matches!(format, DocFormat::Pptx | DocFormat::Ppt) {
        let mut slides = Vec::new();
        let mut md_parts = Vec::new();
        for (idx, section) in doc.sections.iter().enumerate() {
            let num = idx + 1;
            if let Some(ref wanted) = shown_pages
                && !wanted.contains(&num)
            {
                continue;
            }
            let mut section_md = undoc::render::render_section_to_string(
                section,
                idx,
                doc_fmt,
                &render_opts,
                &resource_map,
            )
            .trim()
            .to_string();
            let title = slide_title(&section_md, section.name.as_deref());
            if let Some(ref notes) = section.notes {
                let note_lines: Vec<String> = notes
                    .iter()
                    .map(|p| p.plain_text())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if !note_lines.is_empty() {
                    if !section_md.is_empty() {
                        section_md.push_str("\n\n");
                    }
                    section_md.push_str(&format!("> **Speaker notes:** {}", note_lines.join(" ")));
                }
            }
            let heading = match &title {
                Some(t) => format!("## Slide {num}: {t}"),
                None => format!("## Slide {num}"),
            };
            if section_md.is_empty() {
                md_parts.push(format!("{heading}\n\n_(no text)_"));
            } else {
                md_parts.push(format!("{heading}\n\n{section_md}"));
            }
            slides.push(SlidePreview {
                number: num,
                title,
                markdown: section_md,
            });
        }
        let markdown = md_parts.join("\n\n---\n\n");
        let empty = total_sections > 0 && non_ws_chars(&markdown) == 0;
        let hint = shown_pages.as_ref().and_then(|p| {
            if p.len() < total_sections {
                Some(format!("Showing {} of {total_sections} slides.", p.len()))
            } else {
                None
            }
        });
        return Ok(ExtractedDoc {
            format: format.as_str().to_string(),
            title: doc.metadata.title.filter(|t| !t.trim().is_empty()),
            page_count: Some(total_sections),
            shown_pages,
            sheets: None,
            slides: Some(slides),
            markdown,
            truncated: false,
            empty_text_layer: empty,
            hint,
        });
    }

    // Word (.docx / .doc)
    let markdown = if let Some(ref wanted) = shown_pages {
        let mut md_parts = Vec::new();
        for (idx, section) in doc.sections.iter().enumerate() {
            let num = idx + 1;
            if !wanted.contains(&num) {
                continue;
            }
            let part = undoc::render::render_section_to_string(
                section,
                idx,
                doc_fmt,
                &render_opts,
                &resource_map,
            );
            if !part.trim().is_empty() {
                md_parts.push(part.trim().to_string());
            }
        }
        md_parts.join("\n\n---\n\n")
    } else {
        undoc::render::to_markdown(&doc, &render_opts)
            .map_err(|e| anyhow!("failed to render {}: {e}", format.as_str()))?
            .trim()
            .to_string()
    };

    let empty = non_ws_chars(&markdown) == 0;
    let page_count = doc
        .metadata
        .page_count
        .map(|p| p as usize)
        .filter(|&p| p > 0)
        .or(Some(total_sections.max(1)));

    Ok(ExtractedDoc {
        format: format.as_str().to_string(),
        title: doc.metadata.title.filter(|t| !t.trim().is_empty()),
        page_count,
        shown_pages,
        sheets: None,
        slides: None,
        markdown,
        truncated: false,
        empty_text_layer: empty,
        hint: None,
    })
}

fn apply_char_budget(doc: &mut ExtractedDoc, budget: usize) {
    if doc.markdown.chars().count() <= budget {
        return;
    }
    let cut_byte = doc
        .markdown
        .char_indices()
        .nth(budget)
        .map(|(idx, _)| idx)
        .unwrap_or(doc.markdown.len());
    doc.markdown.truncate(cut_byte);
    doc.markdown.push_str(
        "\n\n… [truncated — pass `pages`, `sheet`/`rows`, or higher `maxChars` to read further]",
    );
    doc.truncated = true;
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write as _;

    fn build_minimal_pdf(text: Option<&str>) -> Vec<u8> {
        let stream_body = match text {
            Some(t) => format!("BT\n/F1 12 Tf\n72 720 Td\n({t}) Tj\nET"),
            None => "q\nQ".to_string(),
        };
        let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        let obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n";
        let obj4 = format!(
            "4 0 obj\n<< /Length {} >>\nstream\n{stream_body}\nendstream\nendobj\n",
            stream_body.len()
        );
        let obj5 = "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n";

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::new();
        for obj in [obj1, obj2, obj3, &obj4, obj5] {
            offsets.push(pdf.len());
            pdf.extend_from_slice(obj.as_bytes());
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
        for off in offsets {
            pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n")
                .as_bytes(),
        );
        pdf
    }

    fn zip_entries(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, body) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(body.as_bytes()).unwrap();
            }
            zw.finish().unwrap();
        }
        buf.into_inner()
    }

    pub(crate) fn build_minimal_docx() -> Vec<u8> {
        zip_entries(&[
            (
                "[Content_Types].xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#,
            ),
            (
                "word/document.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Project Brief</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Zero-dependency Rust extraction works.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>DOCX</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Ready</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#,
            ),
        ])
    }

    pub(crate) fn build_minimal_xlsx() -> Vec<u8> {
        zip_entries(&[
            (
                "[Content_Types].xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Revenue" sheetId="1" r:id="rId1"/>
    <sheet name="Costs" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Quarter</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Q1</t></is></c><c r="B2"><v>1200</v></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>Q2</t></is></c><c r="B3"><v>1500</v></c></row>
  </sheetData>
</worksheet>"#,
            ),
            (
                "xl/worksheets/sheet2.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Cost</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Cloud</t></is></c><c r="B2"><v>300</v></c></row>
  </sheetData>
</worksheet>"#,
            ),
        ])
    }

    fn build_minimal_pptx() -> Vec<u8> {
        zip_entries(&[
            (
                "[Content_Types].xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/presentation.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
</p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Roadmap Overview</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#,
            ),
            (
                "ppt/slides/slide2.xml",
                r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Architecture Metrics</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#,
            ),
        ])
    }

    #[test]
    fn extracts_pdf_text_and_detects_empty_text_layer() {
        let pdf = build_minimal_pdf(Some("Hello WebACP PDF World"));
        let doc = extract_bytes(&pdf, "hello.pdf", &ExtractOptions::default()).unwrap();
        assert_eq!(doc.format, "pdf");
        assert_eq!(doc.page_count, Some(1));
        assert!(!doc.empty_text_layer);
        assert!(doc.markdown.contains("Hello WebACP PDF World"));

        let scanned = build_minimal_pdf(None);
        let blank = extract_bytes(&scanned, "scan.pdf", &ExtractOptions::default()).unwrap();
        assert_eq!(blank.page_count, Some(1));
        assert!(blank.empty_text_layer);
        assert!(blank.hint.is_some());
    }

    #[test]
    fn extracts_docx_headings_paragraphs_and_tables() {
        let docx = build_minimal_docx();
        let doc = extract_bytes(&docx, "brief.docx", &ExtractOptions::default()).unwrap();
        assert_eq!(doc.format, "docx");
        assert!(!doc.empty_text_layer);
        assert!(doc.markdown.contains("Project Brief"), "{}", doc.markdown);
        assert!(
            doc.markdown
                .contains("Zero-dependency Rust extraction works."),
            "{}",
            doc.markdown
        );
        assert!(
            doc.markdown.contains('|')
                && doc.markdown.contains("Item")
                && doc.markdown.contains("Status"),
            "{}",
            doc.markdown
        );
        assert!(
            doc.markdown.contains("DOCX") && doc.markdown.contains("Ready"),
            "{}",
            doc.markdown
        );
    }

    #[test]
    fn extracts_xlsx_sheets_with_filtering_and_row_windows() {
        let xlsx = build_minimal_xlsx();
        let all = extract_bytes(&xlsx, "finance.xlsx", &ExtractOptions::default()).unwrap();
        assert_eq!(all.format, "xlsx");
        assert_eq!(all.page_count, Some(2));
        let sheets = all.sheets.as_ref().unwrap();
        assert_eq!(sheets.len(), 2);
        assert_eq!(sheets[0].name, "Revenue");
        assert_eq!(sheets[0].headers, vec!["Quarter", "Amount"]);
        assert_eq!(sheets[0].rows, vec![vec!["Q1", "1200"], vec!["Q2", "1500"]]);

        let filtered = extract_bytes(
            &xlsx,
            "finance.xlsx",
            &ExtractOptions {
                sheet: Some("costs".into()),
                rows: Some("1-2".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(filtered.sheets.as_ref().unwrap().len(), 1);
        assert_eq!(filtered.sheets.as_ref().unwrap()[0].name, "Costs");
        assert!(filtered.markdown.contains("| Cloud | 300 |"));
    }

    #[test]
    fn extracts_pptx_slides_and_supports_page_selection() {
        let pptx = build_minimal_pptx();
        let deck = extract_bytes(&pptx, "deck.pptx", &ExtractOptions::default()).unwrap();
        assert_eq!(deck.format, "pptx");
        assert_eq!(deck.page_count, Some(2));
        let slides = deck.slides.as_ref().unwrap();
        assert_eq!(slides.len(), 2);
        assert!(slides[0].markdown.contains("Roadmap Overview"));
        assert!(slides[1].markdown.contains("Architecture Metrics"));

        let page2 = extract_bytes(
            &pptx,
            "deck.pptx",
            &ExtractOptions {
                pages: Some("2-2".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let slides2 = page2.slides.as_ref().unwrap();
        assert_eq!(slides2.len(), 1);
        assert_eq!(slides2[0].number, 2);
        assert!(page2.markdown.contains("Architecture Metrics"));
        assert!(!page2.markdown.contains("Roadmap Overview"));
    }
}
