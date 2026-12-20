//! Read the diagram stored by draw.io without rendering the enclosing image.
use crate::{codec, Result};
use std::path::Path;

pub enum Format {
    Png,
    Svg,
}

pub fn format(path: &Path) -> Option<Format> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.ends_with(".drawio.png") {
        Some(Format::Png)
    } else if name.ends_with(".drawio.svg") {
        Some(Format::Svg)
    } else {
        None
    }
}

pub fn extract(format: Format, bytes: &[u8]) -> Result<String> {
    let mut text = match format {
        Format::Png => png(bytes)?,
        Format::Svg => svg(bytes)?,
    };
    for _ in 0..2 {
        if !text.trim().starts_with('%') {
            break;
        }
        text = codec::decode_uri(text.trim().as_bytes())?;
    }
    let data = text.trim();
    if data.is_empty() {
        return Err("Missing embedded diagram".into());
    }
    if data.starts_with("<mxGraphModel") || !data.starts_with('<') {
        return Ok(format!(
            r#"<mxfile><diagram name="Page-1">{data}</diagram></mxfile>"#
        ));
    }
    Ok(text)
}

const MISSING: &str = "No embedded diagram. Export with a copy of the diagram included.";

fn svg(bytes: &[u8]) -> Result<String> {
    let doc = roxmltree::Document::parse_with_options(
        std::str::from_utf8(bytes)?,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            entity_resolver: None,
            ..Default::default()
        },
    )?;
    let root = doc.root_element();
    if !root.has_tag_name("svg") {
        return Err("Expected SVG root".into());
    }
    let data = root.attribute("content").ok_or(MISSING)?.trim();
    if data.starts_with(['<', '%']) {
        return Ok(data.to_owned());
    }
    // Older SVG exports use base64 of JavaScript escape(), including UTF-16 %uXXXX.
    let decoded = codec::unbase64(data)?;
    let mut units = Vec::new();
    let mut rest = decoded.as_slice();
    while let Some((&byte, tail)) = rest.split_first() {
        if byte == b'%' {
            let (len, start) = if tail.starts_with(b"u") {
                (5, 1)
            } else {
                (2, 0)
            };
            let hex = tail.get(start..len).ok_or("Truncated SVG escape")?;
            units.push(u16::from_str_radix(std::str::from_utf8(hex)?, 16)?);
            rest = &tail[len..];
        } else {
            units.push(byte.into());
            rest = tail;
        }
    }
    Ok(String::from_utf16(&units)?)
}

fn field(data: &[u8]) -> Result<(&[u8], &[u8])> {
    let i = data
        .iter()
        .position(|b| *b == 0)
        .ok_or("Truncated PNG text field")?;
    Ok((&data[..i], &data[i + 1..]))
}

fn png(bytes: &[u8]) -> Result<String> {
    let mut rest = bytes
        .strip_prefix(b"\x89PNG\r\n\x1a\n")
        .ok_or("Invalid PNG signature")?;
    while !rest.is_empty() {
        let header = rest.get(..8).ok_or("Truncated PNG header")?;
        let size = u32::from_be_bytes(header[..4].try_into()?) as usize;
        let kind = &header[4..];
        let data = rest.get(8..8 + size).ok_or("Truncated PNG data")?;
        rest = rest.get(12 + size..).ok_or("Truncated PNG checksum")?;
        if kind == b"IEND" {
            break;
        }
        if !matches!(kind, b"tEXt" | b"zTXt" | b"iTXt") {
            continue;
        }
        let (key, body) = field(data)?;
        if !matches!(key, b"mxfile" | b"mxGraphModel") {
            continue;
        }
        let (compressed, payload) = match kind {
            b"zTXt" => (true, body.strip_prefix(&[0]).ok_or("Invalid zTXt method")?),
            b"iTXt" => {
                let [flag @ 0..=1, 0, fields @ ..] = body else {
                    return Err("Invalid iTXt header".into());
                };
                let (_, translated) = field(fields)?;
                (*flag == 1, field(translated)?.1)
            }
            _ => (false, body),
        };
        let inflated;
        let raw = if compressed {
            inflated = codec::png_inflate(payload)?;
            &inflated[..]
        } else {
            payload
        };
        let text = match std::str::from_utf8(raw) {
            Ok(s) => s.to_owned(),
            Err(_) => raw.iter().copied().map(char::from).collect(),
        };
        return Ok(if kind == b"zTXt" && text.trim().starts_with('%') {
            text.replace('+', " ")
        } else {
            text
        });
    }
    Err(MISSING.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use flate2::{
        write::{DeflateEncoder, ZlibEncoder},
        Compression,
    };
    use std::io::Write;

    fn chunk(kind: &[u8], prefix: &[u8], bytes: &[u8]) -> Vec<u8> {
        let size = ((prefix.len() + bytes.len()) as u32).to_be_bytes();
        [
            b"\x89PNG\r\n\x1a\n".as_slice(),
            &size,
            kind,
            prefix,
            bytes,
            &[0; 4],
        ]
        .concat()
    }

    #[test]
    fn png_variants_and_truncation() {
        let xml = b"%3CmxGraphModel+id%3D%27a%27%2F%3E";
        let mut raw = DeflateEncoder::new(Vec::new(), Compression::fast());
        raw.write_all(xml).unwrap();
        let mut zlib = ZlibEncoder::new(Vec::new(), Compression::fast());
        zlib.write_all(xml).unwrap();
        for bytes in [raw.finish().unwrap(), zlib.finish().unwrap()] {
            let png = chunk(b"zTXt", b"mxGraphModel\0\0", &bytes);
            assert!(extract(Format::Png, &png)
                .unwrap()
                .contains("<mxGraphModel id='a'/>"));
            assert!(extract(Format::Png, &png[..png.len() - 1]).is_err());
            let itxt = chunk(b"iTXt", b"mxfile\0\x01\0en\0title\0", &bytes);
            assert!(extract(Format::Png, &itxt).unwrap().contains("Model+id"));
        }
        let text = chunk(b"tEXt", b"mxfile\0", b"%253CmxGraphModel%252F%253E");
        assert!(extract(Format::Png, &text)
            .unwrap()
            .contains("<mxGraphModel/>"));
        assert!(extract(Format::Png, b"<svg/>").is_err());
        assert!(extract(Format::Svg, &text).is_err());
    }

    #[test]
    fn legacy_svg_and_root_only() {
        let data = STANDARD.encode("%3CmxGraphModel%20id%3D%27%u4E2D%27%2F%3E");
        let svg = format!("<svg content='{data}'/>");
        assert!(extract(Format::Svg, svg.as_bytes())
            .unwrap()
            .contains("id='中'"));
        assert!(extract(Format::Svg, b"<svg><g content='x'/></svg>").is_err());
    }
}
