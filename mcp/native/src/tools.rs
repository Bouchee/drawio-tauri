use crate::{live, Result};
use rmcp::model::Tool;
use serde_json::Value;

pub fn catalog() -> Result<Vec<Tool>> {
    // Keep the upstream essentials in sync without embedding the full reference in tools/list.
    let essentials = include_str!("../../shared/xml-essentials.md")
        .trim()
        .replace("\r\n", "\n")
        .replace("defaultLabelBackgroundColor=page;", "edgeVersion=1;");
    let mut entries: Vec<Value> = serde_json::from_str(include_str!("tools.json"))?;
    let xml = entries
        .iter()
        .find(|t| t["name"] == "open_drawio_xml")
        .ok_or("Missing XML tool")?["inputSchema"]["properties"]
        .clone();
    for entry in &mut entries {
        if entry["name"] == "create_drawio_file" {
            for key in ["postLayout", "direction", "routing"] {
                entry["inputSchema"]["properties"][key] = xml[key].clone();
            }
        }
        let open = entry["name"]
            .as_str()
            .is_some_and(|n| n.starts_with("open_drawio_"));
        if let Some(Value::String(description)) = entry.get_mut("description") {
            if open {
                description.insert_str(0, "Open in the local draw.io Tauri editor on macOS or Windows. Returns the file path. ");
            }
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
        Some("xml") => Ok(include_str!("../../shared/xml-reference.md")),
        Some("mermaid") => Ok(include_str!("../../shared/mermaid-reference.md")),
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
        let schema =
            |name: &str| &tools.iter().find(|t| t.name == name).unwrap().input_schema["properties"];
        for key in ["postLayout", "direction", "routing"] {
            assert!(schema("open_drawio_xml")[key].is_object());
            assert_eq!(
                schema("open_drawio_xml")[key],
                schema("create_drawio_file")[key]
            );
        }
        let insert = &schema("insert_cells")["cells"];
        let update = &schema("update_cells")["cells"];
        assert_eq!(insert["maxItems"], 100);
        assert_eq!(update["maxItems"], insert["maxItems"]);
        assert_eq!(update["items"]["minProperties"], 2);
        assert!(insert["items"]["properties"].get("id").is_none());
        for batch in [insert, update] {
            let fields = &batch["items"]["properties"];
            for key in ["x", "y", "width", "height"] {
                assert_eq!(fields[key]["maximum"], 100000);
                assert_eq!(
                    fields[key]["minimum"],
                    if key == "x" || key == "y" { -100000 } else { 1 }
                );
            }
            assert_eq!(fields["label"], schema("connect_cells")["label"]);
        }
        for tool in &tools {
            let desc = tool.description.as_deref().unwrap();
            if tool.name.starts_with("open_drawio_") {
                assert!(desc.contains("macOS or Windows"));
            }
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
                    &include_str!("../../shared/xml-essentials.md")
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
