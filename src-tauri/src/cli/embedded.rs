//! Directory discovery only. Explicit inputs still use the editor and report errors.
use flate2::read::ZlibDecoder;
use memchr::memmem::{find, find_iter};
use std::io::Read;

// Use the same container decoders as the disk page tools, without their filename policy.
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
#[allow(dead_code)]
#[path = "../../../mcp/native/src/codec.rs"]
mod codec;
#[allow(dead_code)]
#[path = "../../../mcp/native/src/embedded.rs"]
mod image;

pub(super) fn contains_diagram(ext: &str, bytes: &[u8]) -> bool {
    let format = match ext {
        "png" => image::Format::Png,
        "svg" => image::Format::Svg,
        "pdf" => return pdf(bytes),
        _ => return false,
    };
    image::extract(format, bytes).is_ok_and(|text| diagram(&text))
}

fn diagram(xml: &str) -> bool {
    roxmltree::Document::parse(xml).is_ok_and(|doc| {
        let root = doc.root_element();
        match root.tag_name().name() {
            "mxGraphModel" => codec::is_model(root),
            // The shared image reader wraps legacy compressed page data as a one-page file.
            "mxfile" => root.children().any(|page| {
                if !page.has_tag_name("diagram") {
                    return false;
                }
                if let Some(model) = page.first_element_child() {
                    return model.next_sibling_element().is_none() && codec::is_model(model);
                }
                // Editor.validateDiagramNode creates an empty model for a blank page.
                let text = page.text().unwrap_or_default().trim();
                text.is_empty()
                    || codec::decode(text).is_ok_and(|xml| {
                        roxmltree::Document::parse(&xml)
                            .is_ok_and(|doc| codec::is_model(doc.root_element()))
                    })
            }),
            _ => false,
        }
    })
}

// PDF writers store the URI-encoded XML in a literal or a UTF-16BE hex string.
fn subject(value: &[u8]) -> Option<bool> {
    if let Some(text) = value.strip_prefix(b"(") {
        let end = b"%3C%2Fmxfile%3E";
        if !text.starts_with(b"%3Cmxfile") {
            return None;
        }
        let data = &text[..find(text, end)? + end.len()];
        return Some(codec::decode_uri(data).is_ok_and(|s| diagram(&s)));
    }
    let hex = value.strip_prefix(b"<")?;
    let hex = hex[..memchr::memchr(b'>', hex)?]
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace());
    let mut data = Vec::new();
    let mut code = 0u16;
    for (n, byte) in hex.enumerate() {
        code = (code << 4) | (byte as char).to_digit(16)? as u16;
        if n % 4 == 3 {
            if n == 3 && code != 0xfeff {
                return None;
            }
            if n > 3 {
                data.push(u8::try_from(code).ok()?)
            }
        }
    }
    Some(codec::decode_uri(&data).is_ok_and(|s| diagram(&s)))
}

fn has_subject(bytes: &[u8]) -> bool {
    find_iter(bytes, b"/Subject ")
        .take(8)
        .any(|i| subject(&bytes[i + 9..]) == Some(true))
}

fn referenced_subject(bytes: &[u8]) -> Option<bool> {
    let object = |dict: &[u8], key: &[u8]| {
        let reference = &dict[find(dict, key)? + key.len()..];
        let mut tokens = reference[..reference.len().min(32)].split(|b| *b == b' ');
        let id = std::str::from_utf8(tokens.next()?)
            .ok()?
            .parse::<u32>()
            .ok()?;
        let generation = std::str::from_utf8(tokens.next()?)
            .ok()?
            .parse::<u32>()
            .ok()?;
        if !tokens.next()?.starts_with(b"R") {
            return None;
        }
        let name = format!("\n{id} {generation} obj\n");
        let body = &bytes[find(bytes, name.as_bytes())? + name.len()..];
        Some(&body[..find(body, b"endobj")?])
    };
    let trailer = &bytes[memchr::memmem::rfind(bytes, b"trailer")?..];
    let info = object(trailer, b"/Info ")?;
    subject(object(info, b"/Subject ")?)
}

fn pdf(bytes: &[u8]) -> bool {
    if !bytes.starts_with(b"%PDF-") {
        return false;
    }
    if has_subject(bytes) || referenced_subject(bytes) == Some(true) {
        return true;
    }
    if !bytes.starts_with(b"%PDF-1.7") {
        return false;
    }
    // Match Editor.extractGraphModelFromPdf's header and attempt limits. Bound total inflated data.
    let mut budget = 64 * 1024 * 1024u64;
    for key in [b"/EmbeddedFile".as_slice(), b"/ObjStm"] {
        let mut attempts = 0;
        let mut rest = bytes;
        while let Some(i) = find(rest, key) {
            rest = &rest[i + key.len()..];
            let header = &rest[..rest.len().min(2048)];
            let Some(start) = find(header, b"stream") else {
                continue;
            };
            let attachment = key == b"/EmbeddedFile";
            if attachment && find(&header[..start], b"application#2Fvnd.jgraph.mxfile").is_none() {
                continue;
            }
            let body = &rest[start + 6..];
            let Some(body) = body
                .strip_prefix(b"\r\n")
                .or_else(|| body.strip_prefix(b"\n"))
            else {
                continue;
            };
            let Some(end) = find(body, b"endstream") else {
                break;
            };
            rest = &body[end + 9..];
            let mut data = Vec::new();
            let ok = ZlibDecoder::new(&body[..end])
                .take(budget + 1)
                .read_to_end(&mut data)
                .is_ok();
            if data.len() as u64 > budget {
                return false;
            }
            budget -= data.len() as u64;
            attempts += 1;
            if ok
                && ((attachment && std::str::from_utf8(&data).is_ok_and(diagram))
                    || (!attachment && has_subject(&data)))
            {
                return true;
            }
            if attempts == 8 {
                break;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    const XML: &str = "<mxfile><diagram><mxGraphModel/></diagram></mxfile>";
    const URL: &str =
        "%3Cmxfile%3E%3Cdiagram%3E%3CmxGraphModel%2F%3E%3C%2Fdiagram%3E%3C%2Fmxfile%3E";

    #[test]
    fn blank_pages_are_diagrams_but_missing_pages_are_not() {
        assert!(diagram("<mxfile><diagram id='blank'/></mxfile>"));
        assert!(diagram("<mxfile><diagram>  </diagram></mxfile>"));
        assert!(!diagram("<mxfile/>"));
        assert!(!diagram("<mxfile><diagram>!!!</diagram></mxfile>"));
    }

    #[test]
    fn plain_and_compressed_pages_must_contain_one_model() {
        for (model, valid) in [
            ("<mxGraphModel/>", true),
            ("<notes/>", false),
            ("<mxGraphModel><diagram/></mxGraphModel>", false),
            ("<mxGraphModel/><mxGraphModel/>", false),
        ] {
            for page in [model.to_owned(), codec::encode(model).unwrap()] {
                let xml = format!("<mxfile><diagram>{page}</diagram></mxfile>");
                assert_eq!(diagram(&xml), valid, "{model}");
            }
        }
    }

    #[test]
    fn images_require_diagram_data() {
        assert!(contains_diagram(
            "png",
            include_bytes!("../../../mcp/mcp-tool-server/test/fixtures/sample.drawio.png")
        ));
        assert!(!contains_diagram(
            "png",
            include_bytes!("../../../mcp/mcp-tool-server/test/fixtures/no-diagram.drawio.png")
        ));
        assert!(contains_diagram(
            "svg",
            format!("<svg content='{URL}'/>").as_bytes()
        ));
        for svg in [
            "<svg/>",
            "<svg content='ABCD'/>",
            "<svg><g content='&lt;mxGraphModel/&gt;'/></svg>",
        ] {
            assert!(!contains_diagram("svg", svg.as_bytes()));
        }
    }

    #[test]
    fn literal_indirect_and_utf16_pdf_subjects() {
        assert!(pdf(format!("%PDF-1.3\n/Subject ({URL})").as_bytes()));
        assert!(pdf(format!("%PDF-1.4\n1 0 obj\n<< /Subject 2 0 R >>\nendobj\n2 0 obj\n({URL})\nendobj\ntrailer\n<< /Info 1 0 R >>").as_bytes()));
        assert!(!pdf(format!("%PDF-1.7\n/Title ({URL})").as_bytes()));
        assert!(!pdf(b"%PDF-1.7\n/Subject <FEFF00410042>"));
        let subject = format!(
            "/Subject <FEFF{}>",
            URL.bytes()
                .map(|b| format!("00{b:02X}"))
                .collect::<String>()
        );
        assert!(pdf(format!("%PDF-1.7\n{subject}").as_bytes()));
        for (kind, data) in [
            ("/ObjStm", subject.as_str()),
            (
                "/EmbeddedFile /Subtype /application#2Fvnd.jgraph.mxfile",
                XML,
            ),
        ] {
            let mut writer = ZlibEncoder::new(Vec::new(), Compression::fast());
            writer.write_all(data.as_bytes()).unwrap();
            let mut bytes = format!("%PDF-1.7\n<< /Type {kind} >>\nstream\n").into_bytes();
            bytes.extend(writer.finish().unwrap());
            assert!(!pdf(&bytes));
            bytes.extend(b"\nendstream");
            assert!(pdf(&bytes));
        }
    }
}
