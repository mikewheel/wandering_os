---
name: regenerate-diagrams
description: Re-render the architecture diagrams — regenerate Mermaid SVGs from the .mmd sources in docs/diagrams/src, or find the editable Lucid originals.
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
- Make the same change in the Lucid original.
- The first run downloads a headless Chromium. CI does not render diagrams.
