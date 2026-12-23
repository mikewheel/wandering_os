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
just diagrams <f>                        # one diagram: docs/diagrams/src/<f>.mmd to docs/diagrams/<f>.svg
just diagrams                            # all of them
just diagrams --out <folder> [<f> ...]   # writes the SVGs to another folder
```

## Gotchas
- Render on a Mac, where an unchanged source renders to the same bytes: after `just diagrams`, `git status` lists only the SVGs whose sources changed, and any other SVG that changes was out of date with its source.
- Mermaid sizes text with the fonts of the machine it runs on, and the diagrams ask for Trebuchet MS, which macOS ships. On Linux, in a cloud session for example, the diagrams come out laid out differently, and those changes come from the fonts. Commit no SVG rendered there.
- Render with `just diagrams` only. [tools/src/diagrams.ts](../../../tools/src/diagrams.ts) pins mmdc, Mermaid, the ELK layout, Puppeteer and the icon set, seeds the frames behind icons and renames Iconify's random ids. Other versions can fail to load the icons or move the layout, and a hand-run `mmdc` draws new frame paths and ids on every run.
- A diagram with an icon drawn as a question mark stops the run. Check the icon name, and that unpkg.com can be reached.
- A table label wider than the diagram's `wrappingWidth` wraps its cells. Safari and the GitHub iOS app (WebKit) share the width out among the columns differently from the Chromium that sized the node, and can push the table's last row out of view. Give the cells of every column but one `white-space:nowrap`, as the workspace and XCTest tables in test-map.mmd do.
- When a merge conflicts in an SVG, resolve the `.mmd` sources, run `just diagrams` and commit its SVGs, in place of merging SVG text.
- A renamed source renders to an SVG of the new name, and `just diagrams` leaves the old SVG in place. Delete the old SVG and update the docs that embed it by path.
- Make the same change in the Lucid original (below).
- The first run downloads the packages and a headless Chromium, which takes several minutes. CI does not render diagrams.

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
