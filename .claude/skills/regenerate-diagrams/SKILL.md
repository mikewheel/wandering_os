---
name: regenerate-diagrams
description: Re-render the architecture diagrams — regenerate Mermaid SVGs from the .mmd sources in docs/diagrams/src, or find and edit the Lucid originals to match.
---
# Regenerate diagrams

The SVGs in `docs/diagrams/` are rendered from Mermaid sources in `docs/diagrams/src/`, and most also have an editable Lucidchart original. After
editing a `.mmd` file, render its SVG and commit both.

## Read first
- docs/diagrams/README.md: the index, the Lucid links and the drawing conventions.

## Commands
```bash
# one diagram
npx -y -p @mermaid-js/mermaid-cli@11.16.0 -p @mermaid-js/layout-elk@0.2.2 mmdc \
  -i docs/diagrams/src/<f>.mmd -o docs/diagrams/<f>.svg --iconPacks @iconify-json/logos

# all of them
for f in docs/diagrams/src/*.mmd; do
  npx -y -p @mermaid-js/mermaid-cli@11.16.0 -p @mermaid-js/layout-elk@0.2.2 mmdc \
    -i "$f" -o "docs/diagrams/$(basename "${f%.mmd}").svg" --iconPacks @iconify-json/logos
done
```

## Gotchas
- Keep `--iconPacks` and both pinned versions. Other combinations draw a question mark in place of each product icon.
- Give the SVG the same base name as its source, because other docs embed it by path.
- Make the same change in the Lucid original (below).
- The first run downloads a headless Chromium. CI does not render diagrams.

## Lucid originals
The first comment in each `.mmd` file names its Lucid document, page and document id. Edit the page in place, so the links in `docs/diagrams/README.md` keep working.

- **Tools:** the Lucid MCP server. Read the resource `lucid://skills/readme` and the script documentation (`lucid_get_script_catalog`, `lucid_load_script_documentation`) before calling `lucid_run_script`.
- **Before editing,** read the document's `lastModified` with `lucid_get_document_metadata`. Lucid has no lock between sessions: if it changed in the last few minutes and the change wasn't yours, ask before editing.
- **Per page:**
  1. Export it with `lucid_export_document_as_PNG`.
  2. Make the change with `lucid_run_script`.
  3. Export again and look at the image at full size.
  4. Compare every node, arrow, label, table row and legend row with the `.mmd` file.
- **Icons:** AWS icons come from the library `aws2024.js`, with shape ids such as `ArchAmazonEventBridgeAWS2024`. For a product logo (Apple, Neo4j, Confluent, MCP), copy an image block that another page already uses.
- **Table rows have a fixed height and clip their text.** `lucid_search_document` still finds text that the exported image hides. Resize the row after changing its text.
- **Auto-sized captions shrink until they are unreadable.** Give them a fixed 8 pt font, the size of the icon names.
- Leave dates, PR numbers and "NEW" markers off the pages. Git history records when a diagram changed.
