//! Native page operations preserve every byte outside the targeted diagram body.
use super::{codec, document, embedded, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use roxmltree::Document;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::HashMap,
    ops::Range,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub struct Reads(HashMap<PathBuf, HashMap<usize, [u8; 32]>>);

struct Page {
    name: Option<String>,
    id: Option<String>,
    element: Range<usize>,
    body: Option<Range<usize>>,
}

impl Page {
    fn raw<'a>(&self, text: &'a str) -> &'a str {
        self.body.clone().map_or("", |range| &text[range])
    }
    fn compressed(&self, text: &str) -> bool {
        let body = self.raw(text).trim();
        !body.is_empty() && !body.starts_with('<')
    }
    fn model<'a>(&self, text: &'a str) -> Result<Cow<'a, str>> {
        if self.compressed(text) {
            let xml = codec::decode(self.raw(text))?;
            let root = model_root(&xml)?;
            return Ok(Cow::Owned(if root.len() == xml.len() {
                xml
            } else {
                root.to_owned()
            }));
        }
        let body = self.raw(text).trim();
        Ok(Cow::Borrowed(if body.is_empty() {
            ""
        } else {
            model_root(body)?
        }))
    }
}

struct Drawing<'a> {
    text: &'a str,
    pages: Vec<Page>,
}

fn parse(text: &str) -> Result<Document<'_>> {
    Document::parse(text).map_err(|e| format!("Invalid XML: {e}").into())
}

fn model_root(text: &str) -> Result<&str> {
    let doc = parse(text)?;
    if !doc.root_element().has_tag_name("mxGraphModel")
        || doc.descendants().any(|node| node.has_tag_name("diagram"))
    {
        return Err("Invalid XML: expected a single mxGraphModel without diagram tags".into());
    }
    Ok(&text[doc.root_element().range()])
}

impl<'a> Drawing<'a> {
    fn parse(text: &'a str) -> Result<Self> {
        let doc = parse(text)?;
        let root = doc.root_element();
        if !root.has_tag_name("mxfile") {
            return Err("Invalid XML: expected mxfile".into());
        }
        let mut pages = Vec::new();
        for node in root.children().filter(|n| n.has_tag_name("diagram")) {
            let element = node.range();
            let raw = &text[element.clone()];
            let body = if raw.ends_with("/>") {
                None
            } else {
                // Start after the opening tag, even if the page name contains '>'.
                let end = element.start + raw.rfind("</").ok_or("Missing closing tag")?;
                let start = node.first_child().map_or(end, |child| child.range().start);
                Some(start..end)
            };
            pages.push(Page {
                element,
                body,
                name: node.attribute("name").map(str::to_owned),
                id: node.attribute("id").map(str::to_owned),
            });
        }
        if pages.is_empty() {
            return Err("Invalid XML: missing diagram page".into());
        }
        Ok(Self { text, pages })
    }

    fn list(&self) -> Value {
        Value::Array(self.pages.iter().enumerate().map(|(index,p)|
            json!({"index":index,"name":p.name,"id":p.id,"approxSizeBytes":p.raw(self.text).len()})
        ).collect())
    }

    fn resolve(&self, key: &Value) -> Result<usize> {
        let key = key
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("page must be a non-empty string (index, name or ID)")?;
        if key.bytes().all(|b| b.is_ascii_digit()) {
            if let Some(index) = key.parse::<usize>().ok().filter(|i| *i < self.pages.len()) {
                return Ok(index);
            }
        }
        for by_name in [true, false] {
            let mut matches = self.pages.iter().enumerate().filter(|(_, p)| {
                let field = if by_name { &p.name } else { &p.id };
                field.as_deref() == Some(key)
            });
            if let Some((index, _)) = matches.next() {
                if matches.next().is_some() {
                    return Err("Ambiguous page. Use its index.".into());
                }
                return Ok(index);
            }
        }
        Err("No page with that name or ID".into())
    }

    fn revision(&self, index: usize) -> [u8; 32] {
        let mut hash = Sha256::new();
        hash.update(&self.text.as_bytes()[..self.pages[0].element.start]);
        hash.update(&self.text.as_bytes()[self.pages[index].element.clone()]);
        hash.update(&self.text.as_bytes()[self.pages.last().unwrap().element.end..]);
        hash.finalize().into()
    }

    fn expand(&self) -> Result<Cow<'a, str>> {
        let mut result = String::new();
        let mut last = 0;
        for page in &self.pages {
            let xml = page.model(self.text)?;
            if let (Cow::Owned(model), Some(range)) = (xml, &page.body) {
                result.push_str(&self.text[last..range.start]);
                result.push_str(&model);
                last = range.end;
            }
        }
        if last == 0 {
            return Ok(Cow::Borrowed(self.text));
        }
        result.push_str(&self.text[last..]);
        parse(&result)?;
        Ok(Cow::Owned(result))
    }

    fn replace(&self, index: usize, xml: &str) -> Result<String> {
        // XML declarations belong to the document, never inside a diagram body.
        let xml = model_root(xml.trim())?;
        // set_page skips the drawing worker. Match shared/edge-version.js without
        // serializing the model again or changing labels, entities or waypoints.
        let mut cleaned = String::new();
        let mut start = 0;
        if xml.contains("edgeVersion") {
            for cell in parse(xml)?
                .descendants()
                .filter(|n| n.has_tag_name("mxCell"))
            {
                if let Some(style) = cell.attribute_node("style") {
                    let range = style.range_value();
                    let raw = &xml[range.clone()];
                    if raw.contains("edgeVersion") {
                        cleaned.push_str(&xml[start..range.start]);
                        cleaned.push_str(
                            &raw.split(';')
                                .filter(|s| s.split('=').next().unwrap().trim() != "edgeVersion")
                                .collect::<Vec<_>>()
                                .join(";"),
                        );
                        start = range.end;
                    }
                }
            }
        }
        let xml = if start == 0 {
            xml
        } else {
            cleaned.push_str(&xml[start..]);
            &cleaned
        };
        let page = &self.pages[index];
        let mut result = self.text.to_owned();
        if let Some(range) = &page.body {
            if page.compressed(self.text) {
                result.replace_range(range.clone(), &codec::encode(xml)?);
            } else {
                result.replace_range(range.clone(), xml);
            }
        } else {
            result.replace_range(
                page.element.end - 2..page.element.end,
                &format!(">{xml}</diagram>"),
            );
        }
        // Validate the exact output, including every compressed sibling, before backup.
        let check = Drawing::parse(&result)?;
        for p in &check.pages {
            p.model(&result)?;
        }
        Ok(result)
    }
}

pub fn expand_input(xml: &str) -> Result<Cow<'_, str>> {
    let trimmed = xml.trim();
    let input = trimmed
        .split_once('\n')
        .filter(|(head, _)| matches!(head.trim(), "```" | "```xml" | "```XML"))
        .and_then(|(_, body)| body.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(xml);
    if input.contains("<mxfile")
        && parse(input).is_ok_and(|d| d.root_element().has_tag_name("mxfile"))
    {
        return Drawing::parse(input)?.expand();
    }
    Ok(Cow::Borrowed(input))
}

pub fn wrap(xml: &str) -> Result<String> {
    let xml = xml.trim();
    let doc = parse(xml)?;
    let root = doc.root_element();
    if root.has_tag_name("mxfile") {
        let file = Drawing::parse(&xml[root.range()])?;
        if file.pages.iter().any(|p| p.compressed(file.text)) {
            return Err("Compressed pages reached the output without drawing passes. Provide valid mxfile XML.".into());
        }
        for page in &file.pages {
            page.model(file.text)?;
        }
        return Ok(format!("{}\n", file.text));
    }
    let model = model_root(xml)?;
    let mut bytes = [0; 15];
    getrandom::fill(&mut bytes).map_err(|_| "Cannot generate page ID")?;
    let id = URL_SAFE_NO_PAD.encode(bytes);
    Ok(format!(
        "<mxfile>\n  <diagram id=\"{id}\" name=\"Page-1\">{}</diagram>\n</mxfile>\n",
        model
    ))
}

fn read_image(format: embedded::Format, bytes: &[u8], name: &str, args: &Value) -> Result<String> {
    let text = embedded::extract(format, bytes)?;
    let drawing = Drawing::parse(&text)?;
    let selected = match name {
        "list_pages" => None,
        "get_page" => Some(drawing.resolve(&args["page"])?),
        _ => return Err("Embedded diagrams are read-only".into()),
    };
    let mut result = None;
    for (index, page) in drawing.pages.iter().enumerate() {
        let model = page
            .model(&text)
            .map_err(|e| format!("Page {index}: {e}"))?;
        if model.is_empty() {
            return Err(format!("Page {index}: missing diagram data").into());
        }
        if Some(index) == selected {
            result = Some(model.into_owned());
        }
    }
    match result {
        Some(xml) => Ok(xml),
        None => Ok(serde_json::to_string_pretty(&drawing.list())?),
    }
}

impl Reads {
    pub fn forget(&mut self, path: &Path) {
        self.0.remove(path);
    }
    pub fn run(
        &mut self,
        name: &str,
        path: PathBuf,
        args: &Value,
        image: Option<embedded::Format>,
    ) -> Result<String> {
        let bytes = document::snapshot(&path)?.1.ok_or("Missing diagram")?;
        if let Some(format) = image {
            return read_image(format, &bytes, name, args)
                .map_err(|e| format!("{}: {e}", path.display()).into());
        }
        let drawing = Drawing::parse(std::str::from_utf8(&bytes)?)?;
        if name == "list_pages" {
            return Ok(serde_json::to_string_pretty(&drawing.list())?);
        }
        let index = drawing.resolve(&args["page"])?;
        let hash = drawing.revision(index);
        if name == "get_page" {
            let model = drawing.pages[index].model(drawing.text)?.into_owned();
            self.0.entry(path).or_default().insert(index, hash);
            return Ok(model);
        }
        if name != "set_page" {
            return Err("Unknown page operation".into());
        }
        let entries=self.0.get_mut(&path).filter(|x|x.get(&index)==Some(&hash))
            .ok_or("Page not read or changed since last read. Call get_page on the target page before set_page.")?;
        let updated =
            drawing.replace(index, args["content"].as_str().ok_or("Missing page XML")?)?;
        document::commit(&path, Some(&bytes), updated.as_bytes(), true)?;
        entries.remove(&index);
        Ok(format!("Updated page {index} in {}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const MODEL: &str = r#"<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>"#;
    const NEW: &str =
        r#"<mxGraphModel><root><mxCell id="1" value="中文 &amp; '"/></root></mxGraphModel>"#;

    #[test]
    fn set_page_only_strips_internal_style_keys() {
        let original = "<mxfile><diagram/></mxfile>";
        let model = "<mxGraphModel><root><mxCell value='edgeVersion=1' style='a=&amp;; edgeVersion =1;edgeVersionX=2;edgeVersion;'/></root></mxGraphModel>";
        let result = Drawing::parse(original).unwrap().replace(0, model).unwrap();
        assert_eq!(
            result,
            format!(
                "<mxfile><diagram>{}</diagram></mxfile>",
                model
                    .replace(" edgeVersion =1;", "")
                    .replace("edgeVersion;", "")
            )
        );
    }

    #[test]
    fn direct_children_and_numeric_names() {
        let xml = format!(
            r#"<mxfile><!--<diagram/>--><diagram name='A > B &amp; C' id="one">{MODEL}</diagram><diagram id="two" name="0"/></mxfile>"#
        );
        let doc = Drawing::parse(&xml).unwrap();
        assert_eq!(doc.pages.len(), 2);
        for key in [json!("0"), json!("A > B & C"), json!("one")] {
            assert_eq!(doc.resolve(&key).unwrap(), 0);
        }
        assert_eq!(doc.resolve(&json!("two")).unwrap(), 1);
        assert_eq!(doc.list()[0]["approxSizeBytes"], MODEL.len());
        assert_eq!(doc.pages[1].model(&xml).unwrap(), "");
        let updated = doc.replace(1, NEW).unwrap();
        assert_eq!(
            updated,
            xml.replace("name=\"0\"/>", &format!("name=\"0\">{NEW}</diagram>"))
        );
    }

    #[test]
    fn empty_and_ambiguous_pages() {
        let xml = r#"<mxfile><diagram name="same" id="1a"></diagram><diagram name="same" id="1b"/></mxfile>"#;
        let doc = Drawing::parse(xml).unwrap();
        for key in [
            json!("same"),
            json!("2"),
            json!(0),
            json!("missing"),
            json!(null),
            json!(-1),
        ] {
            assert!(doc.resolve(&key).is_err());
        }
        assert_eq!(doc.resolve(&json!("1b")).unwrap(), 1);
        assert_eq!(doc.pages[0].model(xml).unwrap(), "");
        assert!(doc.replace(0, MODEL).unwrap().contains(MODEL));
    }

    #[test]
    fn mixed_compression_and_untouched_bytes() {
        let encoded = codec::encode(NEW).unwrap();
        let xml=format!("<mxfile>\n<diagram name='中文'>{MODEL}</diagram>\n<diagram>{encoded}</diagram></mxfile>");
        let doc = Drawing::parse(&xml).unwrap();
        assert_eq!(doc.pages[1].model(&xml).unwrap(), NEW);
        assert_eq!(doc.replace(0, NEW).unwrap(), xml.replace(MODEL, NEW));
        let updated = doc.replace(1, MODEL).unwrap();
        let edited = Drawing::parse(&updated).unwrap();
        assert!(edited.pages[1].compressed(&updated));
        assert_eq!(edited.pages[1].model(&updated).unwrap(), MODEL);
        assert_eq!(expand_input(&xml).unwrap(), xml.replace(&encoded, NEW));
        assert!(wrap(&xml).is_err());
        let expanded = expand_input(&xml).unwrap();
        assert_eq!(wrap(&expanded).unwrap().trim(), xml.replace(&encoded, NEW));
    }

    #[test]
    fn declarations_and_numeric_selectors() {
        let declared = format!(r#"<?xml version="1.0" encoding="UTF-8"?>{NEW}"#);
        let encoded = codec::encode(&declared).unwrap();
        let long = "999999999999999999999999";
        let text = format!(
            r#"<mxfile><diagram name="2025">{MODEL}</diagram><diagram name="2026" id="{long}">{encoded}</diagram></mxfile>"#
        );
        let drawing = Drawing::parse(&text).unwrap();
        assert!(drawing.resolve(&json!(0)).is_err());
        for key in ["1", "2026", long] {
            assert_eq!(drawing.resolve(&json!(key)).unwrap(), 1);
        }
        for i in [0, 1] {
            let updated = drawing.replace(i, &declared).unwrap();
            let expanded = expand_input(&updated).unwrap();
            assert!(!expanded.contains("<?xml"));
            assert_eq!(
                Drawing::parse(&expanded).unwrap().pages[i]
                    .model(&expanded)
                    .unwrap(),
                NEW
            );
        }
        let fence = format!("```xml\n{text}\n```");
        assert_eq!(expand_input(&fence).unwrap(), text.replace(&encoded, NEW));
    }

    #[test]
    fn malformed_input_and_nested_pages() {
        for invalid in [
            r#"<mxGraphModel 1bad="x"/>"#,
            "<mxGraphModel>]]></mxGraphModel>",
            "<mxGraphModel/><mxGraphModel/>",
            "<!DOCTYPE x [<!ENTITY a 'x'>]><mxGraphModel>&a;</mxGraphModel>",
            "<mxGraphModel><diagram/></mxGraphModel>",
            "<mxGraphModel>\0</mxGraphModel>",
            "<mxGraphModel>&#0;</mxGraphModel>",
            "<mxfile><diagram><mxGraphModel/><mxGraphModel/></diagram></mxfile>",
            "<mxfile/>",
            "<mxfile><diagram>bad!</diagram></mxfile>",
            "<mxGraphModel><a></b></mxGraphModel>",
        ] {
            assert!(wrap(invalid).is_err(), "{invalid}");
        }
        let bad = codec::encode("<mxGraphModel>]]></mxGraphModel>").unwrap();
        assert!(wrap(&format!("<mxfile><diagram>{bad}</diagram></mxfile>")).is_err());
    }

    #[test]
    fn standalone_model_and_declaration() {
        let wrapped = wrap(&format!("<?xml version=\"1.0\"?>{MODEL}")).unwrap();
        let doc = Drawing::parse(&wrapped).unwrap();
        assert_eq!(doc.list()[0]["name"], "Page-1");
        assert_eq!(doc.pages[0].id.as_ref().unwrap().len(), 20);
        assert_eq!(doc.pages[0].model(&wrapped).unwrap(), MODEL);
    }
}
