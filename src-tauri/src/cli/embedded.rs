//! Directory discovery only. Explicit inputs still use the editor and report errors.
use flate2::read::ZlibDecoder;
use memchr::memmem::{find, find_iter};
use std::io::Read;

// Use the same container decoders as the disk page tools, without their filename policy.
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
#[allow(dead_code)]
#[path = "../../../shared/rust/codec.rs"]
mod codec;
#[allow(dead_code)]
#[path = "../../../shared/rust/embedded.rs"]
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

const fn is_pdf_ws(b: u8) -> bool {
    matches!(b, b'\0' | b'\t' | b'\n' | b'\x0c' | b'\r' | b' ')
}

fn skip_pdf_ws(mut bytes: &[u8]) -> &[u8] {
    while let Some((&b, rest)) = bytes.split_first() {
        if is_pdf_ws(b) {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn trim_pdf_ws_end(mut bytes: &[u8]) -> &[u8] {
    while let Some((&b, rest)) = bytes.split_last() {
        if is_pdf_ws(b) {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn key_values<'a, 'b>(
    bytes: &'a [u8],
    key: &'b [u8],
    allow_delimiter: bool,
) -> impl Iterator<Item = &'a [u8]> + use<'a, 'b> {
    find_iter(bytes, key).filter_map(move |i| {
        let after = &bytes[i + key.len()..];
        let &next = after.first()?;
        (is_pdf_ws(next) || (allow_delimiter && matches!(next, b'(' | b'<')))
            .then(|| skip_pdf_ws(after))
    })
}

fn has_subject(bytes: &[u8]) -> bool {
    key_values(bytes, b"/Subject", true)
        .take(8)
        .any(|value| subject(value) == Some(true))
}

fn find_object(bytes: &[u8], id: u32, generation: u32) -> Option<&[u8]> {
    for pos in find_iter(bytes, b"obj") {
        let after = &bytes[pos + 3..];
        if !after
            .first()
            .is_none_or(|&b| is_pdf_ws(b) || matches!(b, b'<' | b'(' | b'[' | b'/' | b'%'))
        {
            continue;
        }
        let prefix = trim_pdf_ws_end(&bytes[..pos]);
        if prefix.len() == pos {
            continue;
        }
        let gen_start = prefix
            .iter()
            .rposition(|&b| !b.is_ascii_digit())
            .map_or(0, |i| i + 1);
        let gen_bytes = &prefix[gen_start..];
        if gen_bytes.is_empty()
            || std::str::from_utf8(gen_bytes).ok().and_then(|s| s.parse::<u32>().ok())
                != Some(generation)
        {
            continue;
        }
        let before_gen = trim_pdf_ws_end(&prefix[..gen_start]);
        if before_gen.len() == gen_start {
            continue;
        }
        let id_start = before_gen
            .iter()
            .rposition(|&b| !b.is_ascii_digit())
            .map_or(0, |i| i + 1);
        let id_bytes = &before_gen[id_start..];
        if id_bytes.is_empty()
            || (id_start > 0 && !is_pdf_ws(before_gen[id_start - 1]))
            || std::str::from_utf8(id_bytes).ok().and_then(|s| s.parse::<u32>().ok()) != Some(id)
        {
            continue;
        }
        let body = skip_pdf_ws(after);
        return Some(&body[..find(body, b"endobj")?]);
    }
    None
}

fn referenced_subject(bytes: &[u8]) -> Option<bool> {
    let object = |dict: &[u8], key: &[u8]| {
        key_values(dict, key, false).find_map(|reference| {
            let mut tokens = reference[..reference.len().min(32)]
                .split(|&b| is_pdf_ws(b))
                .filter(|t| !t.is_empty());
            let id = std::str::from_utf8(tokens.next()?)
                .ok()?
                .parse::<u32>()
                .ok()?;
            let generation = std::str::from_utf8(tokens.next()?)
                .ok()?
                .parse::<u32>()
                .ok()?;
            let r = tokens.next()?;
            if r != b"R"
                && !(r.starts_with(b"R")
                    && matches!(r[1], b'/' | b'>' | b']' | b')' | b'(' | b'<' | b'%'))
            {
                return None;
            }
            find_object(bytes, id, generation)
        })
    };
    let trailer = &bytes[memchr::memmem::rfind(bytes, b"trailer")?..];
    let info = object(trailer, b"/Info")?;
    subject(object(info, b"/Subject")?)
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
        assert!(pdf(format!("%PDF-1.4\n/Subject\t({URL})").as_bytes()));
        assert!(pdf(format!("%PDF-1.4\n/Subject\r\n({URL})").as_bytes()));
        assert!(pdf(format!("%PDF-1.4\n/Subject({URL})").as_bytes()));
        assert!(!pdf(format!("%PDF-1.4\n/SubjectTitle ({URL})").as_bytes()));
        assert!(pdf(format!("%PDF-1.4\n1 0 obj\n<< /Subject 2 0 R >>\nendobj\n2 0 obj\n({URL})\nendobj\ntrailer\n<< /Info 1 0 R >>").as_bytes()));
        assert!(pdf(format!("%PDF-1.4\n11 0 obj\n<< /Title (wrong) >>\nendobj\n1 0\tobj<< /Subject\r\n2\t0\tR>>\nendobj\r\n2 0 obj\r\n({URL})\r\nendobj\r\ntrailer\r\n<< /Info\t1\t0\tR>>").as_bytes()));
        assert!(!pdf(format!("%PDF-1.4\n11 0 obj\n<< /Subject 2 0 R >>\nendobj\n2 0 obj\n({URL})\nendobj\ntrailer\n<< /Info 1 0 R >>").as_bytes()));
        assert!(!pdf(format!("%PDF-1.7\n/Title ({URL})").as_bytes()));
        assert!(!pdf(b"%PDF-1.7\n/Subject <FEFF00410042>"));
        let hex = format!(
            "<FEFF{}>",
            URL.bytes()
                .map(|b| format!("00{b:02X}"))
                .collect::<String>()
        );
        assert!(pdf(format!("%PDF-1.7\n/Subject{hex}").as_bytes()));
        assert!(pdf(format!("%PDF-1.7\n/Subject\t{hex}").as_bytes()));
        let subject = format!("/Subject {hex}");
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
