use super::{live, Result};
use rmcp::model::Tool;
use serde_json::Value;

pub fn catalog() -> Result<Vec<Tool>> {
    // Keep the upstream essentials in sync without embedding the full reference in tools/list.
    let essentials = include_str!("../../mcp/shared/xml-essentials.md")
        .trim()
        .replace("\r\n", "\n")
        .replace("defaultLabelBackgroundColor=page;", "edgeVersion=1;");
    let mut entries: Vec<Value> = serde_json::from_str(include_str!("tools.json"))?;
    for entry in &mut entries {
        if let Some(Value::String(description)) = entry.get_mut("description") {
            *description = description.replace("{{xml_essentials}}", &essentials);
        }
    }
    let mut tools = entries
        .into_iter()
        .map(serde_json::from_value)
        .collect::<std::result::Result<Vec<Tool>, _>>()?;
    tools.extend(live::tools()?);
    Ok(tools)
}

pub fn reference(format: Option<&str>) -> Result<&'static str> {
    match format {
        Some("xml") => Ok(include_str!("../../mcp/shared/xml-reference.md")),
        Some("mermaid") => Ok(include_str!("../../mcp/shared/mermaid-reference.md")),
        _ => Err("format must be xml or mermaid".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_catalog_keeps_all_names_and_reference_hints() {
        let tools = catalog().unwrap();
        assert_eq!(
            tools
                .iter()
                .map(|t| &t.name)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            16
        );
        assert_eq!(tools.len(), 16);
        for tool in &tools {
            let desc = tool.description.as_deref().unwrap();
            assert!(!desc.contains('\r'));
            assert!(desc.chars().count() <= 2048 && !desc.contains("{{xml_essentials}}"));
            if matches!(
                tool.name.as_ref(),
                "open_drawio_xml" | "open_drawio_mermaid"
            ) {
                assert!(desc.contains("get_drawio_reference"));
            }
            if matches!(tool.name.as_ref(), "open_drawio_xml" | "create_drawio_file") {
                let content = &tool.input_schema["properties"]["content"]["description"];
                assert!(content.as_str().unwrap().contains("edgeVersion=1"));
            }
            if tool.name == "open_drawio_xml" {
                assert!(desc.contains(
                    &include_str!("../../mcp/shared/xml-essentials.md")
                        .trim()
                        .replace("\r\n", "\n")
                        .replace("defaultLabelBackgroundColor=page;", "edgeVersion=1;")
                ));
            }
        }
        assert!(reference(Some("xml")).unwrap().contains("mxGraphModel"));
        assert!(!reference(Some("mermaid")).unwrap().is_empty());
        assert!(reference(None).is_err());
    }
}
