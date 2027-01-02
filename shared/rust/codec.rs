// draw.io stores Base64(raw DEFLATE(encodeURIComponent(xml))).
use super::Result;
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine,
};
use flate2::{write::DeflateEncoder, Compression, Decompress, FlushDecompress, Status};
use percent_encoding::{percent_decode, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use std::io::Write;

const LIMIT: usize = 64 * 1024 * 1024;
const URI: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(39)
    .remove(b'(')
    .remove(b')');

// A valid compressed stream can contain arbitrary text. Check the model before using it.
pub fn is_model(node: roxmltree::Node<'_, '_>) -> bool {
    node.has_tag_name("mxGraphModel") && !node.descendants().any(|n| n.has_tag_name("diagram"))
}

pub fn encode(xml: &str) -> Result<String> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    let mut size = 0;
    for chunk in utf8_percent_encode(xml, URI) {
        size += chunk.len();
        if size > LIMIT {
            return Err("Encoded page exceeds 64 MiB".into());
        }
        encoder.write_all(chunk.as_bytes())?;
    }
    Ok(STANDARD.encode(encoder.finish()?))
}

pub fn decode(body: &str) -> Result<String> {
    inflate(&unbase64(body)?, LIMIT)
}

pub fn unbase64(body: &str) -> Result<Vec<u8>> {
    let b64 = body.split_ascii_whitespace().collect::<String>();
    let bytes = if b64.ends_with('=') {
        STANDARD.decode(b64)?
    } else {
        STANDARD_NO_PAD.decode(b64)?
    };
    Ok(bytes)
}

fn inflate(bytes: &[u8], limit: usize) -> Result<String> {
    decode_uri(&decompress(bytes, false, limit)?)
}

pub fn png_inflate(bytes: &[u8]) -> Result<Vec<u8>> {
    let zlib = bytes.len() >= 2
        && bytes[0] & 15 == 8
        && u16::from_be_bytes([bytes[0], bytes[1]]).is_multiple_of(31);
    decompress(bytes, zlib, LIMIT)
}

fn decompress(bytes: &[u8], zlib: bool, limit: usize) -> Result<Vec<u8>> {
    let mut decoder = Decompress::new(zlib);
    let mut out = Vec::new();
    let mut chunk = [0; 16384];
    loop {
        let start = decoder.total_in() as usize;
        let status = decoder.decompress(&bytes[start..], &mut chunk, FlushDecompress::None)?;
        let size = decoder.total_out() as usize;
        if size > limit {
            return Err("Inflated page exceeds size limit".into());
        }
        let count = size - out.len();
        out.extend_from_slice(&chunk[..count]);
        if status == Status::StreamEnd {
            if decoder.total_in() as usize != bytes.len() {
                return Err("Trailing compressed data".into());
            }
            break;
        }
        if count == 0 && decoder.total_in() as usize == start {
            return Err("Truncated compressed page".into());
        }
    }
    Ok(out)
}

pub fn decode_uri(out: &[u8]) -> Result<String> {
    // percent_decode tolerates invalid escapes, whereas decodeURIComponent rejects them.
    for (i, c) in out.iter().enumerate() {
        if *c == b'%'
            && !out
                .get(i + 1..i + 3)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
        {
            return Err("Invalid percent escape in compressed page".into());
        }
    }
    Ok(percent_decode(out).decode_utf8()?.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_limits_and_bad_streams() {
        let xml = "中文 🧭 + % / ' ~ ! &".repeat(2000);
        let data = encode(&xml).unwrap();
        assert_eq!(decode(&data).unwrap(), xml);
        let bytes = STANDARD.decode(data).unwrap();
        assert!(inflate(&bytes, 1024)
            .unwrap_err()
            .to_string()
            .contains("limit"));
        assert!(inflate(&bytes[..bytes.len() - 1], LIMIT).is_err());
        assert!(decode("not a diagram!").is_err());
    }
}
