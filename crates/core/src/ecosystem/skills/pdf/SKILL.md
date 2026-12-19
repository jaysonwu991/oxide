---
name: pdf
description: Extract, compare, assemble or produce PDF files.
---

Map the requested pages to physical page indices, accounting for cover sheets and printed numbering. Inspect representative pages for selectable text, scans, columns, forms and tables. Use available tools such as pdfinfo, pdftotext -layout or PyMuPDF. OCR only pages needing it if supported, and verify ambiguous digits against the page image.

For extraction, preserve row boundaries, units and footnotes. Cite page numbers and flag unreadable fields. For comparisons align sections by headings before reporting changes with old and new page references.

For creation or assembly work on a copy. Use a layout engine or PDF library, embed appropriate fonts, and preserve page sizes and rotation. Avoid invalidating signatures silently. Reopen the result, check page count and order, sample extracted text and render changed pages to check margins and glyphs. Return the file path or extracted findings, naming any checks unavailable.
