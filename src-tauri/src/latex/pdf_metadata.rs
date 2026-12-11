//! Update metadata at save time, leaving the compiled page objects in place.

use encoding_rs::{Encoding, UTF_16BE, UTF_16LE};
use lopdf::{
    Dictionary, Document, IncrementalDocument, Object, Stream, decode_text_string, text_string,
};
use roxmltree::Node;
use std::ops::Range;

const SUFFIX: &str = " (MDraft)";
const RDF: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XMP: &str = "http://ns.adobe.com/xap/1.0/";
const MAX_XMP: usize = 8 * 1024 * 1024;

type Result<T> = std::result::Result<T, &'static str>;

/// None means both representations already agree. On error the caller saves
/// the unmodified engine output and reports why metadata could not be added.
pub(super) fn mark_creator(bytes: &[u8]) -> Result<Option<Vec<u8>>> {
    let doc = Document::load_mem(bytes).map_err(|_| "the PDF could not be read.")?;
    if doc.is_encrypted() || doc.was_encrypted() || doc.xref_start == 0 {
        return Err("the PDF is encrypted or its cross-reference table could not be verified.");
    }
    let root = doc
        .trailer
        .get(b"Root")
        .and_then(|root| doc.dereference(root))
        .and_then(|(id, root)| Ok((id, root.as_dict()?)))
        .map_err(|_| "the PDF catalog could not be read.")?;
    let (Some(root_id), catalog) = root else {
        return Err("the PDF catalog has no object reference.");
    };
    if catalog.has(b"Perms")
        || doc.objects.values().any(|obj| {
            obj.as_dict()
                .is_ok_and(|dict| dict.has(b"ByteRange") && dict.has(b"Contents"))
        })
    {
        return Err("the PDF contains a signature or certification.");
    }

    let mut info = optional_object(&doc, &doc.trailer, b"Info")?
        .map(Object::as_dict)
        .transpose()
        .map_err(|_| "the PDF information dictionary could not be read.")?
        .cloned()
        .unwrap_or_default();
    let original = optional_object(&doc, &info, b"Creator")?
        .map(decode_text_string)
        .transpose()
        .map_err(|_| "Creator is not a readable PDF text string.")?;
    let creator = creator_name(original.as_deref().unwrap_or(""));
    let info_changed = original.as_deref() != Some(creator.as_str());

    // Prepare both changes before writing either. A malformed XMP packet must
    // not cause the information dictionary and the packet to disagree.
    let xmp = updated_xmp(&doc, catalog, &creator)?;
    if !info_changed && xmp.is_none() {
        return Ok(None);
    }
    let catalog_update = xmp.map(|xmp| (catalog.clone(), xmp));
    let mut update = IncrementalDocument::create_from(bytes.to_vec(), doc);
    if info_changed {
        info.set("Creator", text_string(&creator));
        let info_id = update.new_document.add_object(info);
        update.new_document.trailer.set("Info", info_id);
    }
    if let Some((mut catalog, xmp)) = catalog_update {
        let stream_id = update.new_document.add_object(xmp);
        catalog.set("Metadata", stream_id);
        update.new_document.set_object(root_id, catalog);
    }
    let mut output = Vec::with_capacity(bytes.len());
    update
        .save_to(&mut output)
        .map_err(|_| "the PDF metadata revision could not be written.")?;
    Ok(Some(output))
}

fn optional_object<'a>(
    doc: &'a Document,
    dict: &'a Dictionary,
    key: &[u8],
) -> Result<Option<&'a Object>> {
    let Some(value) = dict.get(key).ok() else {
        return Ok(None);
    };
    let (_, value) = doc
        .dereference(value)
        .map_err(|_| "a PDF metadata reference could not be resolved.")?;
    Ok((!matches!(value, Object::Null)).then_some(value))
}

fn creator_name(original: &str) -> String {
    let name = original.trim_end().trim_end_matches(SUFFIX);
    if name.trim().is_empty() || name.trim() == "MDraft" {
        "MDraft".into()
    } else {
        format!("{name}{SUFFIX}")
    }
}

fn updated_xmp(doc: &Document, catalog: &Dictionary, creator: &str) -> Result<Option<Stream>> {
    let Some(metadata) = optional_object(doc, catalog, b"Metadata")? else {
        return Ok(None);
    };
    let stream = metadata
        .as_stream()
        .map_err(|_| "the XMP metadata is not a PDF stream.")?;
    let bytes = stream
        .get_plain_content_with_limit(MAX_XMP)
        .map_err(|_| "the XMP stream could not be decoded within its size limit.")?;
    if bytes.len() > MAX_XMP {
        return Err("the XMP stream exceeds the metadata size limit.");
    }
    let (encoding, bom) = Encoding::for_bom(&bytes).unwrap_or((encoding_rs::UTF_8, 0));
    let xml = encoding
        .decode_without_bom_handling_and_without_replacement(&bytes[bom..])
        .ok_or("the XMP character encoding could not be read.")?;
    let Some(xml) = sync_creator_tool(&xml, creator)? else {
        return Ok(None);
    };
    let mut updated = bytes[..bom].to_vec();
    if encoding == UTF_16BE || encoding == UTF_16LE {
        for unit in xml.encode_utf16() {
            updated.extend(if encoding == UTF_16BE {
                unit.to_be_bytes()
            } else {
                unit.to_le_bytes()
            });
        }
    } else {
        updated.extend(xml.into_bytes());
    }
    let mut dict = stream.dict.clone();
    for key in [b"Filter".as_slice(), b"DecodeParms", b"DL"] {
        dict.remove(key);
    }
    Ok(Some(Stream::new(dict, updated)))
}

fn sync_creator_tool(xml: &str, creator: &str) -> Result<Option<String>> {
    let packet = roxmltree::Document::parse(xml).map_err(|_| "the XMP packet is not valid XML.")?;
    let mut graphs = packet
        .descendants()
        .filter(|node| node.has_tag_name((RDF, "RDF")));
    let graph = graphs.next().ok_or("the XMP packet has no RDF graph.")?;
    if graphs.next().is_some() {
        return Err("the XMP packet has more than one RDF graph.");
    }
    let escaped = escape_xml(creator)?;
    let element = format!("<xmp:CreatorTool xmlns:xmp=\"{XMP}\">{escaped}</xmp:CreatorTool>");
    let descriptions: Vec<_> = graph
        .children()
        .filter(|node| node.has_tag_name((RDF, "Description")))
        .filter(|node| !node.has_attribute((RDF, "ID")) && !node.has_attribute((RDF, "nodeID")))
        .collect();
    let about = document_subject(&descriptions)?;
    let mut found = false;
    let mut edits = Vec::new();
    for description in descriptions
        .into_iter()
        .filter(|node| node.attribute((RDF, "about")).unwrap_or("") == about)
    {
        if let Some(attribute) = description.attribute_node((XMP, "CreatorTool")) {
            found = true;
            if attribute.value() != creator {
                let range = attribute.range();
                // The parser validates the attribute. Work from its actual
                // quotes because range_value stores offsets in bounded fields.
                let value = xml
                    .as_bytes()
                    .get(range.clone())
                    .ok_or("invalid XMP attribute range.")?;
                let (&quote, before_quote) =
                    value.split_last().ok_or("empty XMP attribute range.")?;
                let open = before_quote
                    .iter()
                    .rposition(|byte| *byte == quote)
                    .ok_or("the XMP CreatorTool attribute has no opening quote.")?;
                edits.push((range.start + open + 1..range.end - 1, escaped.as_str()));
            }
        }
        for property in description
            .children()
            .filter(|node| node.has_tag_name((XMP, "CreatorTool")))
        {
            found = true;
            if property.attributes().len() != 0 || property.children().any(|child| !child.is_text())
            {
                return Err("the XMP CreatorTool property is not a simple text value.");
            }
            if property.text().unwrap_or("") != creator {
                edits.push((property.range(), element.as_str()));
            }
        }
    }
    if !found {
        let about = escape_xml(about)?;
        let description = format!(
            "<rdf:Description xmlns:rdf=\"{RDF}\" rdf:about=\"{about}\">{element}</rdf:Description>"
        );
        return append_xml_child(xml, graph.range(), &description).map(Some);
    }
    if edits.is_empty() {
        return Ok(None);
    }
    edits.sort_unstable_by_key(|(range, _)| range.start);
    let mut output = xml.to_owned();
    for (range, value) in edits.into_iter().rev() {
        if output.get(range.clone()).is_none() {
            return Err("the XMP CreatorTool location could not be verified.");
        }
        output.replace_range(range, value);
    }
    Ok(Some(output))
}

fn document_subject<'a, 'input: 'a>(descriptions: &[Node<'a, 'input>]) -> Result<&'a str> {
    let mut subjects = descriptions
        .iter()
        .map(|node| node.attribute((RDF, "about")).unwrap_or(""));
    let first = subjects.next().unwrap_or("");
    if first.is_empty() || subjects.clone().any(str::is_empty) {
        Ok("")
    } else if subjects.all(|subject| subject == first) {
        Ok(first)
    } else {
        Err("the document-level XMP subject is ambiguous.")
    }
}

fn append_xml_child(xml: &str, range: Range<usize>, child: &str) -> Result<String> {
    let graph = xml
        .get(range.clone())
        .ok_or("the XMP graph location could not be verified.")?;
    let mut output = xml.to_owned();
    if graph.ends_with("/>") {
        let name = graph[1..]
            .split(|ch: char| ch.is_whitespace() || ch == '/')
            .next()
            .unwrap_or("");
        output.replace_range(range.end - 2..range.end, &format!(">{child}</{name}>"));
    } else {
        let end = graph
            .rfind("</")
            .ok_or("the XMP graph has no closing tag.")?;
        output.insert_str(range.start + end, child);
    }
    Ok(output)
}

fn escape_xml(value: &str) -> Result<String> {
    let mut escaped = String::new();
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            '\n' => escaped.push_str("&#10;"),
            '\r' => escaped.push_str("&#13;"),
            '\t' => escaped.push_str("&#9;"),
            '\u{0000}'..='\u{001f}' | '\u{fffe}' | '\u{ffff}' => {
                return Err("Creator contains a character that XMP cannot represent.");
            }
            _ => escaped.push(ch),
        }
    }
    Ok(escaped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{dictionary, xref::XrefType};

    fn fixture(creator: Option<Object>, xmp: Option<Vec<u8>>, xref: XrefType) -> Vec<u8> {
        let mut document = Document::with_version("1.7");
        document.reference_table.cross_reference_type = xref;
        let pages =
            document.add_object(dictionary! { "Type" => "Pages", "Count" => 0, "Kids" => vec![] });
        let mut catalog = dictionary! { "Type" => "Catalog", "Pages" => pages };
        if let Some(bytes) = xmp {
            let mut stream = Stream::new(
                dictionary! { "Type" => "Metadata", "Subtype" => "XML" },
                bytes,
            );
            stream.compress().unwrap();
            catalog.set("Metadata", document.add_object(stream));
        }
        let root = document.add_object(catalog);
        let mut info =
            dictionary! { "Producer" => text_string("Converter"), "Title" => text_string("Café") };
        if let Some(creator) = creator {
            info.set("Creator", document.add_object(creator));
        }
        let info = document.add_object(info);
        document.trailer.set("Root", root);
        document.trailer.set("Info", info);
        let mut bytes = Vec::new();
        document.save_to(&mut bytes).unwrap();
        bytes
    }

    fn info(doc: &Document, key: &[u8]) -> String {
        let info = optional_object(doc, &doc.trailer, b"Info")
            .unwrap()
            .unwrap()
            .as_dict()
            .unwrap();
        decode_text_string(optional_object(doc, info, key).unwrap().unwrap()).unwrap()
    }

    #[test]
    fn creator_values_are_idempotent() {
        for (input, expected) in [
            (None, "MDraft"),
            (Some(" "), "MDraft"),
            (Some("MDraft"), "MDraft"),
            (Some("LaTeX (MDraft)"), "LaTeX (MDraft)"),
            (Some("LaTeX (MDraft)  "), "LaTeX (MDraft)"),
            (Some("LaTeX (MDraft) (MDraft)"), "LaTeX (MDraft)"),
            (Some("Café & TeX"), "Café & TeX (MDraft)"),
        ] {
            let source = fixture(input.map(text_string), None, XrefType::CrossReferenceTable);
            let updated = mark_creator(&source).unwrap();
            let output = updated.as_deref().unwrap_or(&source);
            assert!(output.starts_with(&source));
            let doc = Document::load_mem(output).unwrap();
            assert_eq!(info(&doc, b"Creator"), expected);
            assert_eq!(info(&doc, b"Producer"), "Converter");
            assert_eq!(info(&doc, b"Title"), "Café");
            assert!(!doc.catalog().unwrap().has(b"Metadata"));
            assert!(mark_creator(output).unwrap().is_none());
        }
    }

    #[test]
    fn stamps_xmp_element_or_attribute_and_keeps_other_metadata() {
        let xml = format!(
            r#"<r:RDF xmlns:r="{RDF}" xmlns:m="{XMP}">
              <r:Description r:about="" m:CreatorTool="Old" m:Label="keep"/>
              <r:Description r:about=""><m:CreatorTool>Older</m:CreatorTool></r:Description>
              <r:Description r:about="other" m:CreatorTool="unrelated"/>
            </r:RDF>"#
        );
        let mut encoded = vec![0xff, 0xfe];
        encoded.extend(xml.encode_utf16().flat_map(u16::to_le_bytes));
        let source = fixture(
            Some(text_string("Café & <TeX>")),
            Some(encoded),
            XrefType::CrossReferenceStream,
        );
        let output = mark_creator(&source).unwrap().unwrap();
        let doc = Document::load_mem(&output).unwrap();
        assert_eq!(info(&doc, b"Creator"), "Café & <TeX> (MDraft)");
        let stream = optional_object(&doc, doc.catalog().unwrap(), b"Metadata")
            .unwrap()
            .unwrap()
            .as_stream()
            .unwrap();
        let bytes = stream.get_plain_content().unwrap();
        assert_eq!(&bytes[..2], [0xff, 0xfe]);
        let (xml, _, invalid) = UTF_16LE.decode(&bytes[2..]);
        assert!(!invalid);
        assert!(xml.contains(r#"m:CreatorTool="Café &amp; &lt;TeX&gt; (MDraft)""#));
        assert!(xml.contains("Café &amp; &lt;TeX&gt; (MDraft)</xmp:CreatorTool>"));
        assert!(xml.contains(r#"m:Label="keep""#));
        assert!(xml.contains(r#"m:CreatorTool="unrelated""#));
        assert!(mark_creator(&output).unwrap().is_none());
    }

    #[test]
    fn fills_an_existing_xmp_packet_or_reports_an_invalid_one() {
        let xml = format!(r#"<rdf:RDF xmlns:rdf="{RDF}"/>"#);
        let update = sync_creator_tool(&xml, "MDraft").unwrap().unwrap();
        assert!(update.contains(">MDraft</xmp:CreatorTool>"));
        assert!(sync_creator_tool(&update, "MDraft").unwrap().is_none());
        let malformed = fixture(
            None,
            Some(b"<not-closed".to_vec()),
            XrefType::CrossReferenceTable,
        );
        assert!(mark_creator(&malformed).is_err());
    }
}
