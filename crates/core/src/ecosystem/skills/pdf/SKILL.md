---
name: pdf
description: Extract, compare, assemble or create PDF files, including scanned pages and tables that need OCR.
---

Map printed page labels to physical PDF pages before selecting a range. Inspect a representative page for layout and selectable text. Use a compatible PDF tool such as Poppler or PyMuPDF if available.

- **Extract or compare:** try the text layer first and use OCR for pages or regions that need it. Check reading order in columns. Preserve table headers, units, row boundaries and footnotes. Verify ambiguous digits or signs against the page image and mark unreadable cells. Align comparisons by heading or key and cite both documents with page references.
- **Assemble or edit:** preserve page size and rotation where possible. Check whether forms, bookmarks or signatures matter. Save a separate output when editing would invalidate a signature and identify that consequence. For redaction, use a tool that removes the underlying content. Verify the saved file visually and check for retained text, annotations or metadata in the affected areas.
- **Create:** use a layout engine or PDF library with appropriate fonts. Keep searchable text when the source supports it.

Reopen the result, check page count and order, render changed or newly created pages, and compare representative extracted text against the source. Return the PDF or extracted findings and identify checks that could not run.
